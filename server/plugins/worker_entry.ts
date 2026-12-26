/// <reference no-default-lib="true" />
/// <reference lib="deno.worker" />
// SPDX-License-Identifier: LGPL-3.0-only

/** Handler functions never leave their owning Worker. The host binds authority. */
import { createUuid } from "../../shared/uuid.ts";
import {
  createOwnershipScope,
  type OwnedResource,
  type OwnershipScope,
} from "../../shared/ownership.js";
import {
  storageDriver,
  StorageError,
  type StorageProvider,
} from "./driver_sdk.ts";
import {
  type AuxiliaryFs,
  type CommandDefinition,
  FS_LIMITS,
  FsError,
  type HandlerRegistration,
  HOOK_NAMES,
  type HookName,
  type HostMessage,
  HTTP_METHODS,
  type InvocationReference,
  type JsonValues,
  jsonValues,
  type WorkerMessage,
} from "./contracts.ts";
import {
  currentWorkerContext,
  registrationPending,
  revokeWorkerContext,
  runBackground,
  runInvocation,
  setBackgroundContext,
} from "./worker_context.ts";
import type {
  AccessAdmission,
  PermissionPublicationOptions,
  PermissionView,
  Source,
} from "./network_contracts.ts";
import { metadataPath, metadataQuery } from "../metadata/contracts.ts";
import { jobDeclaration, jobDependencies } from "./service_jobs.ts";
import {
  type Driver,
  DRIVER_METHODS,
  type DriverCapabilities,
  type DriverInstanceSnapshot,
} from "./driver_contract.ts";

type Handler = (...args: unknown[]) => unknown;
type Disposer = () => unknown;
interface PluginModule {
  getSelectors?: () => unknown;
  parseNode?: (node: unknown, ctx: PluginCtx) => unknown;
  onSync?: (ctx: PluginCtx) => unknown;
  activate?: (ctx: PluginCtx | DriverCtx) => unknown;
  deactivate?: (ctx: PluginCtx | DriverCtx) => unknown;
}
export interface DriverCtx {
  createUuid(): string;
  instance: DriverInstanceSnapshot;
  secrets: { get(key: string): Promise<string | null> };
  driver: {
    serve(driver: Driver): void;
    hint(): Promise<void>;
    storage(provider: StorageProvider, options?: { name?: string }): Driver;
    StorageError: typeof StorageError;
  };
  register(disposer: Disposer): Disposer;
  timers: PluginCtx["timers"];
}
export interface PluginCtx {
  createUuid(): string;
  search(term: string): Promise<unknown>;
  readNote(path: string): Promise<unknown>;
  listPaths(): Promise<unknown>;
  readFile(path: string): Promise<unknown>;
  pathPrefix(): Promise<string>;
  resolvePath(target: string): Promise<string>;
  hooks: { on(name: HookName, handler: Handler): Disposer };
  commands: {
    register(definition: CommandDefinition, handler: Handler): Disposer;
  };
  settings: { read(): Promise<unknown>; subscribe(handler: Handler): Disposer };
  permissions: {
    declare(
      input: unknown,
      options?: PermissionPublicationOptions,
    ): Promise<PermissionView>;
    requestAccess(
      input: unknown,
      options?: PermissionPublicationOptions,
    ): Promise<AccessAdmission>;
    status(): Promise<PermissionView>;
  };
  data: {
    load(): Promise<unknown>;
    save(values: JsonValues, revision: number): Promise<unknown>;
  };
  actions: {
    request(action: string, args: unknown): Promise<unknown>;
    onResult(handler: Handler): Disposer;
    result(requestId: string): Promise<unknown>;
  };
  files: {
    read(path: string): Promise<unknown>;
    /** `options.base` (required): what the plugin read, or {kind:"absent"};
     * `options.onStale`: "copy" (default) or "refuse". */
    requestWrite(
      path: string,
      bytes: Uint8Array,
      options?: { base?: unknown; onStale?: unknown },
    ): Promise<unknown>;
  };
  fs: AuxiliaryFs;
  jobs: {
    afterActivation(definition: { id: string }, handler: Handler): Disposer;
  };
  /** Legacy backup: best-effort displaced bytes delivered after commit.
   * The write never waits for this handler. */
  versioning: {
    onOffer(handler: Handler, options?: { after?: string[] }): Disposer;
  };
  changes: { subscribe(handler: Handler): Disposer };
  metadata: {
    get(path: string): Promise<unknown>;
    query(query: unknown): Promise<unknown>;
    watch(query: unknown, handler: Handler): Disposer;
  };
  snapshot: JsonValues;
  register(disposer: Disposer): Disposer;
  timers: {
    setTimeout(handler: Disposer, ms: number): Disposer;
    setInterval(handler: Disposer, ms: number): Disposer;
  };
}

let generation = "";
let initialized = false;
let role: "render" | "service" | "driver" = "render";
let driverCtx: DriverCtx | undefined;
let plugin: PluginModule | null = null;
let stopping = false;
let activating = false;
let sequence = 0;
let declaredHooks = new Set<HookName>();
let permissionsSource: Source | undefined;
const handlers = new Map<string, Handler>();
const handlerKinds = new Map<string, HandlerRegistration["kind"]>();
const resources = createOwnershipScope();
interface ManagedResource {
  scope: OwnershipScope;
  handle: OwnedResource<undefined>;
}
const continuationResources = new Map<string, ManagedResource>();
const pendingRpc = new Map<
  number,
  {
    contextId: string;
    retiring: boolean;
    filesystem: boolean;
    resolve(value: unknown): void;
    reject(error: Error): void;
  }
>();
function send(message: WorkerMessage) {
  self.postMessage(message);
}
function reason(error: unknown): string {
  return error instanceof Error ? error.message : "plugin handler failed";
}
function rpc(
  method: string,
  args: unknown[],
  reference?: InvocationReference,
): Promise<unknown> {
  if (stopping) {
    return Promise.reject(
      method.startsWith("fs.")
        ? new FsError("fs_generation_revoked")
        : new Error("plugin generation is stopping"),
    );
  }
  let context;
  try {
    context = reference ?? currentWorkerContext();
  } catch (error) {
    return Promise.reject(
      method.startsWith("fs.") ? new FsError("fs_generation_revoked") : error,
    );
  }
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    pendingRpc.set(id, {
      resolve,
      reject,
      contextId: context.id,
      retiring: method === "context.release",
      filesystem: method.startsWith("fs."),
    });
    send({
      type: "rpc",
      generation,
      id,
      method,
      args,
      pre: context.pre,
      contextId: context.id,
    });
  });
}
function own(disposer: Disposer): Disposer {
  if (stopping) throw new Error("plugin generation is stopping");
  if (typeof disposer !== "function") {
    throw new Error("disposer must be callable");
  }
  const handle = resources.defer(disposer);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    return resources.release(handle);
  };
}
function register(
  registration: HandlerRegistration,
  handler: Handler,
): Disposer {
  if (stopping) throw new Error("plugin generation is stopping");
  if (
    role !== "service" && !(role === "driver" && registration.kind === "driver")
  ) {
    throw new Error("application handlers require the server runtime entry");
  }
  if (typeof handler !== "function") {
    throw new Error("handler must be callable");
  }
  const handlerId = `handler-${++sequence}`;
  jsonValues(registration);
  return managed((context) => {
    handlers.set(handlerId, handler);
    handlerKinds.set(handlerId, registration.kind);
    send({
      type: "register",
      generation,
      handlerId,
      registration,
      contextId: context.id,
    });
    return () => {
      handlers.delete(handlerId);
      handlerKinds.delete(handlerId);
      send({ type: "unregister", generation, handlerId });
    };
  });
}
/** Reserve resource custody before host admission or arming any resource. */
function managed(
  arm: (context: InvocationReference, current: () => boolean) => Disposer,
): Disposer {
  const parent = currentWorkerContext();
  const scope = createOwnershipScope();
  const handle = resources.defer(() =>
    scope.releaseAll().then((report) => report.throwIfFailed())
  );
  let cancelled = false;
  const release = () => {
    if (cancelled) return;
    cancelled = true;
    scope.retire();
    return resources.release(handle);
  };
  const current = () => !scope.retired && !stopping;
  const admit = async (context: InvocationReference) => {
    // Cancellation before admission is an ordinary outcome, not a failure of
    // the invocation that created and released the resource.
    if (!current()) {
      if (context.kind === "continuation") {
        await rpc("context.release", [], context).catch(() => undefined);
      }
      return;
    }
    if (context.kind === "continuation") {
      continuationResources.set(context.id, { scope, handle });
      scope.defer(() => {
        continuationResources.delete(context.id);
        // Host retirement may already have closed it; still join its ACK.
        return rpc("context.release", [], context).catch(() => undefined);
      });
    }
    await scope.acquire(() => arm(context, current), (dispose) => dispose());
  };
  if (parent.kind === "background") {
    // Background registrations arm synchronously during activation.
    scope.defer(arm(parent, current));
  } else {
    const admission = rpc("context.derive", []).then(
      (value) => admit(value as InvocationReference),
      (error) => {
        if (current()) throw error;
      },
    ).catch(async (error) => {
      await release();
      throw error;
    });
    registrationPending(admission);
  }
  return release;
}
function timer(
  callback: Disposer,
  milliseconds: number,
  interval: boolean,
): Disposer {
  if (stopping) throw new Error("plugin generation is stopping");
  if (!Number.isFinite(milliseconds) || milliseconds < 0) {
    throw new Error("timer duration must be non-negative");
  }
  let busy = false;
  const release = managed((context, current) => {
    const run = async () => {
      if (!current() || busy) return;
      busy = true;
      let firing: InvocationReference | undefined;
      try {
        if (context.kind === "continuation") {
          firing = await rpc(
            "context.begin",
            [],
            context,
          ) as InvocationReference;
          if (!current()) return;
          await runInvocation(firing, async () => await callback());
        } else await runBackground(async () => await callback());
      } catch {
        if (role === "driver") {
          send({
            type: "initError",
            generation,
            value: "driver managed timer failed",
          });
          return;
        }
        if (context.kind === "background") {
          runBackground(() =>
            rpc("diagnostic", ["managed_timer_failed"]).catch(() => undefined)
          );
        }
      } finally {
        if (firing) {
          await rpc("context.release", [], firing).catch(() => undefined);
        }
        if (!interval) await release();
        busy = false;
      }
    };
    const id = interval
      ? setInterval(run, milliseconds)
      : setTimeout(run, milliseconds);
    return () => interval ? clearInterval(id) : clearTimeout(id);
  });
  return release;
}
const ctx: PluginCtx = {
  createUuid,
  search: (term) => rpc("search", [term]),
  readNote: (path) => rpc("readNote", [path]),
  listPaths: () => rpc("listPaths", []),
  readFile: (path) => rpc("readFile", [path]),
  pathPrefix: () => rpc("pathPrefix", []) as Promise<string>,
  resolvePath: (target) => rpc("resolvePath", [target]) as Promise<string>,
  hooks: {
    on: (name, handler) => {
      if (!HOOK_NAMES.includes(name) || !declaredHooks.has(name)) {
        throw new Error("hook must be supported and declared in the manifest");
      }
      return register({ kind: "hook", id: name }, handler);
    },
  },
  commands: {
    register: (definition, handler) =>
      register({ kind: "command", id: definition.id, definition }, handler),
  },
  settings: {
    read: () => rpc("settings.read", []),
    subscribe: (handler) =>
      register({ kind: "settings-change", id: "settings-change" }, handler),
  },
  permissions: {
    declare: (input, options) =>
      rpc("permissions.declare", [
        input,
        options ?? { source: permissionsSource },
      ]) as Promise<PermissionView>,
    requestAccess: (input, options) =>
      rpc("permissions.requestAccess", [
        input,
        options ?? { source: permissionsSource },
      ]) as Promise<AccessAdmission>,
    status: () => rpc("permissions.status", []) as Promise<PermissionView>,
  },
  data: {
    load: () => rpc("data.load", []),
    save: (values, revision) =>
      rpc("data.save", [jsonValues(values), revision]),
  },
  actions: {
    request: (action, args) => {
      // Synchronous rejection: a guard must never schedule mutations, and
      // a try/catch in the handler must see it (the host re-checks anyway).
      if (currentWorkerContext().pre) {
        throw new Error(
          "mutating action requests are forbidden during a pre-hook",
        );
      }
      return rpc("actions.request", [action, args]);
    },
    onResult: (handler) =>
      register({ kind: "action-result", id: "action-result" }, handler),
    result: (requestId) => rpc("actions.result", [requestId]),
  },
  files: {
    read: (path) => rpc("files.read", [path]),
    requestWrite: (path, bytes, options) => {
      if (currentWorkerContext().pre) {
        throw new Error(
          "mutating action requests are forbidden during a pre-hook",
        );
      }
      return rpc("files.requestWrite", [path, bytes, options]);
    },
  },
  snapshot: {},
  jobs: {
    afterActivation: (definition, handler) => {
      if (role !== "service" || !activating) {
        throw new Error("jobs require service activation");
      }
      const declared = jobDeclaration(definition);
      return register(
        { kind: "job", id: declared.id, definition: declared },
        handler,
      );
    },
  },
  versioning: {
    onOffer: (handler, options) =>
      register({
        kind: "versioning",
        id: "versioning",
        ...(options === undefined
          ? {}
          : { definition: { after: jobDependencies(options) } }),
      }, handler),
  },
  changes: {
    subscribe: (handler) =>
      register({ kind: "changes", id: "changes" }, handler),
  },
  metadata: {
    get: (path) => rpc("metadata.get", [metadataPath(path)]),
    query: (query) => rpc("metadata.query", [metadataQuery(query)]),
    watch: (query, handler) =>
      register({
        kind: "metadata-watch",
        id: "metadata-watch",
        query: metadataQuery(query),
      }, handler),
  },
  fs: {
    stat: (path, options) =>
      fsRpc("stat", [path, options]) as ReturnType<AuxiliaryFs["stat"]>,
    realPath: (path, options) =>
      fsRpc("realPath", [path, options]) as ReturnType<AuxiliaryFs["realPath"]>,
    readFile: (path, options) =>
      fsRpc("readFile", [path, options]) as ReturnType<AuxiliaryFs["readFile"]>,
    writeFile: (path, bytes, options) =>
      fsMutation("writeFile", [path, bytes, options]) as ReturnType<
        AuxiliaryFs["writeFile"]
      >,
    rename: (from, to, options) =>
      fsMutation("rename", [from, to, options]) as ReturnType<
        AuxiliaryFs["rename"]
      >,
    remove: (path, options) =>
      fsMutation("remove", [path, options]) as ReturnType<
        AuxiliaryFs["remove"]
      >,
    mkdir: (path, options) =>
      fsMutation("mkdir", [path, options]) as ReturnType<AuxiliaryFs["mkdir"]>,
  },
  register: own,
  timers: {
    setTimeout: (handler, ms) => timer(handler, ms, false),
    setInterval: (handler, ms) => timer(handler, ms, true),
  },
};
function createDriverCtx(
  instance: DriverInstanceSnapshot,
  capabilities: DriverCapabilities,
): DriverCtx {
  let served = false;
  return Object.freeze({
    createUuid,
    instance: immutable(structuredClone(instance)) as DriverInstanceSnapshot,
    secrets: Object.freeze({
      get: (key: string) =>
        rpc("driver.secret", [key]) as Promise<string | null>,
    }),
    driver: Object.freeze({
      serve(driver: Driver) {
        if (
          served || !driver || typeof driver !== "object" ||
          Object.keys(driver).some((key) =>
            !DRIVER_METHODS.includes(key as never)
          ) ||
          DRIVER_METHODS.some((method) => typeof driver[method] !== "function")
        ) {
          throw new Error("driver must serve one complete lifecycle");
        }
        served = true;
        for (const method of DRIVER_METHODS) {
          const handler = driver[method].bind(driver) as Handler;
          register({ kind: "driver", id: method }, handler);
        }
      },
      hint: () => rpc("driver.hint", []) as Promise<void>,
      storage: (provider: StorageProvider, options?: { name?: string }) =>
        storageDriver(provider, options, capabilities),
      StorageError,
    }),
    register: own,
    timers: Object.freeze({ ...ctx.timers }),
  });
}
function fsMutation(method: string, args: unknown[]): Promise<unknown> {
  let context;
  try {
    context = currentWorkerContext();
  } catch {
    throw new FsError("fs_generation_revoked");
  }
  if (role !== "service" || context.pre) {
    throw new FsError("fs_denied");
  }
  return fsRpc(method, args);
}
let outstandingFs = 0;
function fsRpc(method: string, input: unknown[]): Promise<unknown> {
  try {
    currentWorkerContext();
  } catch {
    throw new FsError("fs_generation_revoked");
  }
  if (role !== "service") throw new FsError("fs_denied");
  if (outstandingFs >= FS_LIMITS.outstanding) throw new FsError("fs_busy");
  const check = (value: unknown) => {
    if (
      typeof value !== "string" || !value ||
      value.length > FS_LIMITS.pathBytes || value.includes("\0")
    ) throw new FsError("fs_invalid_path");
    const bytes = new TextEncoder().encode(value);
    if (
      bytes.length > FS_LIMITS.pathBytes ||
      new TextDecoder().decode(bytes) !== value
    ) throw new FsError("fs_invalid_path");
  };
  check(input[0]);
  if (method === "rename") check(input[1]);
  const args = [...input];
  if (method === "writeFile") {
    if (
      !(input[1] instanceof Uint8Array) ||
      input[1].byteLength > FS_LIMITS.bodyBytes
    ) throw new FsError("fs_too_large");
    args[1] = new Uint8Array(input[1]);
  }
  const index = method === "writeFile" || method === "rename" ? 2 : 1,
    options = args[index];
  if (options !== undefined) {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new FsError("fs_invalid_path");
    }
    const raw = options as Record<string, unknown>;
    const allowed = method === "stat"
      ? ["sourceKey"]
      : method === "rename"
      ? ["sourceKey", "sourceToken", "destination"]
      : method === "remove"
      ? ["sourceKey", "token"]
      : method === "mkdir"
      ? ["sourceKey", "expect", "recursive"]
      : ["sourceKey", "expect"];
    if (
      Object.keys(raw).some((key) => !allowed.includes(key)) ||
      (raw.sourceKey !== undefined &&
        (typeof raw.sourceKey !== "string" ||
          raw.sourceKey.length > FS_LIMITS.pathBytes))
    ) throw new FsError("fs_invalid_path");
    for (const name of ["expect", "destination"]) {
      if (raw[name] === undefined) continue;
      const condition = raw[name] as Record<string, unknown>;
      if (
        !condition || typeof condition !== "object" ||
        Array.isArray(condition) ||
        !(condition.kind === "absent" && Object.keys(condition).length === 1 ||
          condition.kind === "exact" && typeof condition.token === "string" &&
            condition.token.length === 64 &&
            Object.keys(condition).length === 2)
      ) throw new FsError("fs_conflict");
    }
    if (
      ["token", "sourceToken"].some((name) =>
        raw[name] !== undefined &&
        (typeof raw[name] !== "string" || (raw[name] as string).length !== 64)
      )
    ) throw new FsError("fs_conflict");
    args[index] = structuredClone(raw);
  }
  outstandingFs++;
  return rpc(`fs.${method}`, args).finally(() => {
    outstandingFs--;
  });
}
const renderAdapters: Record<
  string,
  (module: PluginModule, args: unknown[]) => unknown
> = {
  getSelectors: (module) => module.getSelectors?.(),
  parseNode: (module, args) => module.parseNode?.(args[0], ctx),
  onSync: (module) => module.onSync?.(ctx),
};
async function cleanup(): Promise<string[]> {
  const report = await resources.releaseAll();
  const errors = report.errors.map(reason);
  handlers.clear();
  handlerKinds.clear();
  for (const pending of pendingRpc.values()) {
    pending.reject(new Error("plugin generation disposed"));
  }
  pendingRpc.clear();
  return errors;
}

/** Only this permission-narrowed process imports plugin endpoint code. */
async function discoverEndpoints(root: string, relative = ""): Promise<void> {
  const encodePath = (value: string) =>
    value.split("/").map(encodeURIComponent).join("/");
  const directory = new URL(relative ? `${encodePath(relative)}/` : "./", root);
  const canonicalRoot = Deno.realPathSync(new URL(root));
  const canonical = Deno.realPathSync(directory);
  if (
    canonical !== canonicalRoot && !canonical.startsWith(`${canonicalRoot}/`)
  ) throw new Error("endpoint directory escapes its plugin root");
  for (const entry of Deno.readDirSync(directory)) {
    if (entry.name.startsWith(".")) continue;
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory) {
      await discoverEndpoints(root, name);
      continue;
    }
    const match = /^(get|post|put|patch|delete|head|options)\.(js|mjs|ts)$/
      .exec(entry.name);
    if (!match) continue;
    const url = new URL(encodePath(name), root);
    const file = Deno.realPathSync(url);
    if (!file.startsWith(`${canonicalRoot}/`)) {
      throw new Error("endpoint module escapes its plugin root");
    }
    const module = await import(url.href);
    if (typeof module.default !== "function") {
      throw new Error("endpoint module requires a default handler");
    }
    const method = match[1].toUpperCase() as typeof HTTP_METHODS[number];
    const pattern = relative ? `/${relative}` : "/";
    register({
      kind: "endpoint",
      id: `${method} ${pattern}`,
      definition: { method, pattern },
    }, (request) => module.default(request, ctx));
  }
}

// Each heartbeat reports how late this worker's own timer fired: diagnostic
// evidence of worker-side starvation, never part of the host's decision.
let heartbeatAt = performance.now();
setInterval(() => {
  const now = performance.now();
  const lateMs = Math.max(0, Math.round(now - heartbeatAt - 250));
  heartbeatAt = now;
  send({ type: "heartbeat", generation, lateMs });
}, 250);

// Fault isolation: a plugin's unhandled rejection is a diagnostic, never a
// worker crash that forfeits registrations and in-flight outcomes.
self.addEventListener("unhandledrejection", (event) => {
  event.preventDefault();
  if (role === "driver") {
    send({
      type: "initError",
      generation,
      value: "driver asynchronous resource failed",
    });
    return;
  }
  rpc("diagnostic", ["unhandled_rejection"]).catch(() => undefined);
});
self.addEventListener("error", (event) => {
  if (role !== "driver") return;
  // A native timer exception may contain a key. Suppress the default Worker
  // error report before sending a value-free failure to the host.
  event.preventDefault();
  send({
    type: "initError",
    generation,
    value: "driver asynchronous resource failed",
  });
});
function immutable(value: unknown): unknown {
  if (
    value && typeof value === "object" && !ArrayBuffer.isView(value) &&
    !(value instanceof ArrayBuffer)
  ) {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}
self.onmessage = async (event: MessageEvent<HostMessage>) => {
  const message = event.data;
  if (message.type === "prepare") {
    if (generation) return;
    generation = message.generation;
    send({ type: "prepared", generation });
    return;
  }
  if (message.type === "init") {
    if (initialized || (generation && generation !== message.generation)) {
      return;
    }
    initialized = true;
    generation = message.generation;
    setBackgroundContext(message.context);
    role = message.role;
    declaredHooks = new Set(message.hooks);
    permissionsSource = message.permissionsSource;
    ctx.snapshot = immutable(structuredClone(message.snapshot)) as JsonValues;
    try {
      if (role === "driver") {
        if (!message.instance || !message.driverCapabilities) {
          throw new Error("driver instance declaration is missing");
        }
        driverCtx = createDriverCtx(
          message.instance,
          message.driverCapabilities,
        );
        // Console arguments are unstructured and may be keys. Drivers report
        // typed, redacted state instead; never forward their raw console text.
        const quiet = () => {};
        for (
          const method of [
            "log",
            "info",
            "debug",
            "warn",
            "error",
            "trace",
            "dir",
            "table",
            "assert",
          ] as const
        ) {
          console[method] = quiet;
        }
      }
      await runBackground(async () => {
        plugin = message.pluginUrl ? await import(message.pluginUrl) : {};
        if (
          role !== "render" && message.pluginUrl &&
          typeof plugin?.activate !== "function"
        ) throw new Error("server runtime entry requires activate(ctx)");
        if (role === "service") {
          activating = true;
          try {
            await plugin?.activate?.(ctx);
          } finally {
            activating = false;
          }
          if (message.endpointsUrl) {
            await discoverEndpoints(message.endpointsUrl);
          }
        }
        if (role === "driver") await plugin?.activate?.(driverCtx!);
      });
      send({
        type: "ready",
        generation,
        exports: Object.keys(plugin ?? {}).filter((key) =>
          typeof plugin?.[key as keyof PluginModule] === "function"
        ),
      });
    } catch (error) {
      // A cleanup that never ends must not look like a slow start.
      if (role !== "driver") send({ type: "failing", generation });
      await cleanup();
      send({
        type: "initError",
        generation,
        value: role !== "render"
          ? "server entry activation or endpoint initialization failed"
          : reason(error),
      });
    }
    return;
  }
  if (message.generation !== generation) return;
  if (message.type === "contextRetired") {
    const resource = continuationResources.get(message.contextId);
    if (resource) {
      resource.scope.retire();
      resources.release(resource.handle).catch(() => undefined);
    }
    for (const [id, pending] of pendingRpc) {
      // The filesystem owner can still report an already-started effect.
      if (
        pending.contextId === message.contextId && !pending.retiring &&
        !pending.filesystem
      ) {
        pendingRpc.delete(id);
        pending.reject(new Error("continuation retired"));
      }
    }
    return;
  }
  if (message.type === "rpcResponse") {
    const pending = pendingRpc.get(message.id);
    if (pending) {
      pendingRpc.delete(message.id);
      if (message.ok) pending.resolve(message.value);
      else {
        const error = Object.assign(
          new Error(String(message.value)),
          message.error ?? {},
        );
        pending.reject(error);
      }
      if (message.receiptRequired) {
        send({ type: "rpcReceipt", generation, id: message.id });
      }
    }
    return;
  }
  if (message.type === "dispose") {
    stopping = true;
    revokeWorkerContext();
    const errors: string[] = [];
    try {
      await plugin?.deactivate?.(role === "driver" ? driverCtx! : ctx);
    } catch (error) {
      errors.push(reason(error));
    }
    errors.push(...await cleanup());
    send({
      type: "result",
      generation,
      id: message.id,
      contextId: message.context.id,
      ok: true,
      value: { errors },
    });
    return;
  }
  if (stopping) return;
  try {
    const value = await runInvocation(message.context, async () => {
      let value: unknown;
      if (message.type === "invoke") {
        const handler = handlers.get(message.handlerId);
        if (!handler) throw new Error("handler registration is unavailable");
        if (
          [
            "hook",
            "settings-change",
            "action-result",
            "versioning",
            "changes",
            "metadata-watch",
          ]
            .includes(
              handlerKinds.get(message.handlerId) ?? "",
            )
        ) message.args.forEach(immutable);
        value = await handler(...message.args);
      } else {
        if (
          !plugin ||
          typeof plugin[message.fn as keyof PluginModule] !== "function"
        ) throw new Error(`plugin has no export '${message.fn}'`);
        const adapter = renderAdapters[message.fn];
        if (!adapter) throw new Error("unsupported rendering adapter");
        value = await adapter(plugin, message.args);
      }
      return value;
    });
    send({
      type: "result",
      generation,
      id: message.id,
      contextId: message.context.id,
      ok: true,
      value,
    });
  } catch (error) {
    send({
      type: "result",
      generation,
      id: message.id,
      contextId: message.context.id,
      ok: false,
      value: role !== "render" ? "plugin handler failed" : reason(error),
    });
  }
};
