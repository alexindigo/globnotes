// SPDX-License-Identifier: LGPL-3.0-only
import { readManifest } from "../../server/plugins/manifest.ts";
import { pluginFixture } from "./plugin_fixture.ts";
import {
  pluginOperationsFixture,
  type PluginOperationsOptions,
  type RpcFault,
} from "./plugin_operations_fixture.ts";

export interface BackupStatus {
  completed: number;
  skipped: number;
  failed: number;
  pendingRecovery: boolean;
  ringCommitted: boolean;
  lastError: { code: string; effect?: string } | null;
  configuration: { retention: number; basePath: string } | null;
}
export type BackupFault = RpcFault;
/** The shipped backup plugin on the real operations stack. */
export async function backupFixture(options: {
  environment?: string;
  fixture?: Awaited<ReturnType<typeof pluginFixture>>;
  fault?: BackupFault;
  variant?: (name: string, text: string) => string;
  scheduler?: PluginOperationsOptions["scheduler"];
} = {}) {
  const id = "globnotes-backup",
    source = new URL("../../plugins/globnotes-backup/", import.meta.url);
  const files: Record<string, string> = {};
  for (
    const name of [
      "service.js",
      "backup.js",
      "journal.js",
      "state.js",
      "endpoints/status/get.js",
    ]
  ) {
    const text = await Deno.readTextFile(new URL(name, source));
    files[name] = options.variant?.(name, text) ?? text;
  }
  const manifest = JSON.parse(
    await Deno.readTextFile(new URL("manifest.json", source)),
  );
  const b = await pluginOperationsFixture({
    id,
    manifest,
    files,
    environment: options.environment,
    fixture: options.fixture,
    fault: options.fault,
    scheduler: options.scheduler,
  });
  const { data, dir, runtime } = b;
  return {
    ...b,
    settings: async () =>
      (await b.fixture.admit(() =>
        data.forPlugin(id).page(readManifest(dir).settings[0])
      )).value,
    async configure(retention: number, basePath = "") {
      return (await b.fixture.admit(async () => {
        // Sequential fixture setup must not invalidate the settings source of
        // admitted recovery/capture work. Tests of concurrent source changes use
        // the data store directly, as a real settings client would.
        await runtime.settleWork(id);
        const current = await data.forPlugin(id).page(
          readManifest(dir).settings[0],
        );
        return await data.forPlugin(id).savePage(
          readManifest(dir).settings[0],
          { retention, basePath },
          current.revision,
          current.sourceKey,
        );
      })).value;
    },
    /** Wait for host delivery as well as the plugin's own processing queue. */
    status: async (): Promise<BackupStatus> => {
      return (await b.fixture.admit(async () => {
        await runtime.settleWork(id);
        const status = await runtime.invokeCommand(id, "status", {}) as
          & BackupStatus
          & { pendingJobs: number };
        const delivery = runtime.status(id)?.versioningPending ?? 0;
        if (status.pendingJobs || delivery) {
          throw new Error(
            `backup owner settled without idle: ${
              JSON.stringify({ status, delivery })
            }`,
          );
        }
        return status;
      })).value;
    },
  };
}
