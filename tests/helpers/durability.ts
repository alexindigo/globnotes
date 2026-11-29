// SPDX-License-Identifier: LGPL-3.0-only
export type DurabilityEvent = { kind: string; file: string; source?: string };
/** Real fsyncs and effects, with an optional one-shot directory failure. */
export function observeDurability<T>(
  run: (
    events: DurabilityEvent[],
    failSync: (file: string, kind?: "directory" | "file") => void,
  ) => T,
  traceUnlink?: string | ((file: string) => boolean),
): T {
  const open = Deno.openSync,
    mkdir = Deno.mkdirSync,
    link = Deno.linkSync,
    rename = Deno.renameSync,
    remove = Deno.removeSync;
  const events: DurabilityEvent[] = [];
  let denied: { file: string; kind: string } | undefined;
  let async = false;
  const restore = () => {
    Deno.openSync = open;
    Deno.mkdirSync = mkdir;
    Deno.linkSync = link;
    Deno.renameSync = rename;
    Deno.removeSync = remove;
  };
  try {
    Deno.openSync = ((file, options) => {
      const handle = open(file, options), sync = handle.syncSync.bind(handle);
      handle.syncSync = () => {
        const directory = handle.statSync().isDirectory;
        events.push({
          kind: directory ? "directory" : "file",
          file: String(file),
        });
        if (
          String(file) === denied?.file &&
          (directory ? "directory" : "file") === denied.kind
        ) {
          denied = undefined;
          throw new Deno.errors.PermissionDenied(
            `fixture ${directory ? "directory" : "file"} fsync failure`,
          );
        }
        sync();
      };
      return handle;
    }) as typeof open;
    Deno.mkdirSync = ((file, options) => {
      mkdir(file, options);
      events.push({ kind: "mkdir", file: String(file) });
    }) as typeof mkdir;
    Deno.linkSync = (from, to) => {
      link(from, to);
      events.push({ kind: "link", file: String(to), source: String(from) });
    };
    Deno.renameSync = (from, to) => {
      rename(from, to);
      events.push({ kind: "rename", file: String(to), source: String(from) });
    };
    if (traceUnlink !== undefined) {
      Deno.removeSync = (file, options) => {
        remove(file, options);
        const name = String(file);
        if (
          typeof traceUnlink === "string"
            ? name === traceUnlink
            : traceUnlink(name)
        ) {
          events.push({ kind: "unlink", file: name });
        }
      };
    }
    const result = run(events, (file, kind = "directory") => {
      denied = { file, kind };
    });
    if (
      result && typeof result === "object" && "finally" in result &&
      typeof result.finally === "function"
    ) {
      async = true;
      return result.finally(restore) as T;
    }
    return result;
  } finally {
    if (!async) restore();
  }
}
