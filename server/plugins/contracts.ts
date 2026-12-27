// SPDX-License-Identifier: LGPL-3.0-only

/** Serializable plugin contract. Authority always comes from the owning host. */
import type { Source } from "./network_contracts.ts";
import type { MetadataQuery } from "../metadata/contracts.ts";
import type {
  DriverCapabilities,
  DriverInstanceSnapshot,
} from "./driver_contract.ts";
/** 2: every write states its base; render Workers cannot write files;
 * versioning (docs/plugin-api.md "Contract version"). */
export const PLUGIN_CONTRACT_VERSION = 2;
export const PLUGIN_LIMITS = Object.freeze({
  activationMs: 10_000,
  disposalMs: 10_000,
  preHookMs: 5_000,
  preOperationMs: 30_000,
  serviceCallMs: 30_000,
  queuedJobs: 64,
  completedReceipts: 256,
  causalDepth: 8,
  httpBytes: 16 * 1024 * 1024,
  controlBytes: 1024 * 1024,
  streamHeartbeatMs: 15_000,
  /** Pending versioning offers per plugin beyond the one in flight. */
  versioningQueue: 8,
  /** Pending displaced bytes per plugin (plus one in-flight body <= 16 MiB). */
  versioningQueueBytes: 32 * 1024 * 1024,
});
export type PluginLimits = { [Key in keyof typeof PLUGIN_LIMITS]: number };
export const FS_LIMITS = Object.freeze({
  bodyBytes: 16 * 1024 * 1024,
  pathBytes: 4096,
  outstanding: 64,
  deadlineMs: 10_000,
});
export type FsToken = string;
export type FsExpect = { kind: "absent" } | { kind: "exact"; token: FsToken };
export type FsOptions = { sourceKey?: string };
export type FsStat = {
  kind: "file" | "directory";
  size: number;
  token: FsToken;
};
export type FsEffect = "none" | "committed" | "unknown";
/** Facade methods that can change files. */
export const AUXILIARY_MUTATIONS = [
  "writeFile",
  "rename",
  "remove",
  "mkdir",
] as const;
export interface AuxiliaryFs {
  stat(path: string, options?: FsOptions): Promise<FsStat | null>;
  realPath(
    path: string,
    options?: FsOptions & { expect?: { kind: "exact"; token: FsToken } },
  ): Promise<string>;
  readFile(
    path: string,
    options?: FsOptions & { expect?: { kind: "exact"; token: FsToken } },
  ): Promise<Uint8Array>;
  writeFile(
    path: string,
    bytes: Uint8Array,
    options: FsOptions & { expect: FsExpect },
  ): Promise<{ token: FsToken }>;
  rename(
    from: string,
    to: string,
    options: FsOptions & { sourceToken: FsToken; destination: FsExpect },
  ): Promise<{ token: FsToken }>;
  remove(path: string, options: FsOptions & { token: FsToken }): Promise<void>;
  mkdir(
    path: string,
    options?: FsOptions & { recursive?: boolean; expect?: FsExpect },
  ): Promise<FsStat>;
}

export const CANCELLABLE_ACTIONS = [
  "create",
  "save",
  "rename",
  "delete",
  "upload",
  "rewrite-refs",
  "file-write",
] as const;
export type CancellableAction = typeof CANCELLABLE_ACTIONS[number];
export type OperationAction = CancellableAction | "sync";
export type HookName =
  | `pre-${CancellableAction}`
  | `on-${OperationAction}`
  | "on-settings-change"
  | "on-operation-error"
  | "on-action-result";
export const HOOK_NAMES: readonly HookName[] = Object.freeze([
  ...CANCELLABLE_ACTIONS.map((a) => `on-${a}` as HookName),
  "on-sync",
  "on-settings-change",
  "on-operation-error",
  "on-action-result",
  ...CANCELLABLE_ACTIONS.map((a) => `pre-${a}` as HookName),
]);

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | JsonValues;
export interface JsonValues {
  [key: string]: JsonValue;
}
export interface RevisionedValues {
  schemaVersion: 1;
  revision: number;
  values: JsonValues;
}

export type PluginStatus =
  | "discovered"
  | "disabled"
  | "starting"
  | "ready"
  | "failed"
  | "stopping";
export interface PluginDiagnostic {
  code: string;
  detail: string;
  operationId?: string;
  action?: string;
}
export type FieldKind =
  | "toggle"
  | "text"
  | "textarea"
  | "number"
  | "slider"
  | "select"
  | "file"
  | "folder"
  | "color";
export type VisibilityCondition =
  & { field: string }
  & ({ equals: string | number | boolean } | {
    oneOf: (string | number | boolean)[];
  });
export type SettingsVisibility = VisibilityCondition | VisibilityCondition[];
export interface SettingsField {
  key: string;
  label: string;
  type: FieldKind;
  default: string | number | boolean;
  description?: string;
  min?: number;
  max?: number;
  step?: number;
  minLength?: number;
  maxLength?: number;
  options?: { label: string; value: string | number | boolean }[];
  visibleWhen?: SettingsVisibility;
}
export interface SettingsGroup {
  id: string;
  label: string;
  description?: string;
  tone?: "warning";
  fields: string[];
}
export interface SettingsPage {
  id: string;
  label: string;
  description?: string;
  renderer: { kind: "declarative-v1"; version: 1 };
  fields: SettingsField[];
  groups?: SettingsGroup[];
}
export interface CommandDefinition {
  id: string;
  label: string;
  target: "server" | "browser" | "editor";
  context?: "app" | "note" | "editing";
  description?: string;
}
export interface HandlerRegistration {
  kind:
    | "hook"
    | "command"
    | "settings-change"
    | "action-result"
    | "endpoint"
    | "versioning"
    | "changes"
    | "metadata-watch"
    | "job"
    | "driver";
  id: string;
  query?: MetadataQuery;
  definition?: CommandDefinition | EndpointDescriptor | { id: string } | {
    after: string[];
  };
}
export const HTTP_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
] as const;
export type HttpMethod = typeof HTTP_METHODS[number];
export interface EndpointDescriptor {
  method: HttpMethod;
  pattern: string;
}
export interface PluginHttpRequest {
  method: HttpMethod;
  path: string;
  params: Record<string, string | number | bigint>;
  query: [string, string][];
  headers: [string, string][];
  body: Uint8Array;
}
export interface PluginHttpResponse {
  status: number;
  headers: [string, string][];
  body: Uint8Array;
}
export interface NoteSnapshot {
  path: string;
  content?: string;
  lastModified?: number;
  contentAvailable: boolean;
}
export interface OperationFact {
  operationId: string;
  action:
    | OperationAction
    | "settings-change"
    | "operation-error"
    | "action-result";
  origin: "api" | "plugin" | "external";
  timestamp: string;
  causalParent?: string;
  causalPlugin?: string;
  causalDepth?: number;
  path?: string;
  oldPath?: string;
  newPath?: string;
  before?: NoteSnapshot | null;
  proposed?: NoteSnapshot | null;
  after?: NoteSnapshot | null;
  contentChanged?: boolean;
  initial?: boolean;
  changedPaths?: string[];
  metadata?: JsonValues;
}
export interface ActionReceipt {
  requestId: string;
  status:
    | "accepted"
    | "running"
    | "completed"
    | "failed"
    | "partial"
    | "unknown"
    | "unavailable";
  operationId?: string;
  result?: unknown;
  error?: PluginDiagnostic;
}
/** No Request/Response, credentials or host context can cross these envelopes. */
export interface InvocationReference {
  id: string;
  kind: "background" | "invocation" | "disposal" | "continuation";
  pre: boolean;
}
export type HostMessage =
  | { type: "contextRetired"; generation: string; contextId: string }
  /** Services only: binds the generation without naming any plugin code. */
  | { type: "prepare"; generation: string }
  | {
    type: "init";
    generation: string;
    role: "render" | "service" | "driver";
    instance?: DriverInstanceSnapshot;
    driverCapabilities?: DriverCapabilities;
    pluginUrl?: string;
    endpointsUrl?: string;
    hooks: HookName[];
    snapshot: JsonValues;
    context: InvocationReference;
    permissionsSource?: Source;
  }
  | {
    type: "invoke";
    generation: string;
    id: number;
    handlerId: string;
    args: unknown[];
    pre: boolean;
    context: InvocationReference;
  }
  | {
    type: "call";
    generation: string;
    id: number;
    fn: string;
    args: unknown[];
    context: InvocationReference;
  }
  | {
    type: "dispose";
    generation: string;
    id: number;
    context: InvocationReference;
  }
  | {
    type: "rpcResponse";
    generation: string;
    id: number;
    ok: boolean;
    value: unknown;
    error?: { status: number; code: string; effect?: FsEffect };
    receiptRequired?: boolean;
  };
export type WorkerMessage =
  /** Answers `prepare`; only then is a service told to run plugin code. */
  | { type: "prepared"; generation: string }
  /** Its own startup failed; `initError` follows once its cleanup has ended. */
  | { type: "failing"; generation: string }
  | { type: "ready"; generation: string; exports: string[] }
  | { type: "rpcReceipt"; generation: string; id: number }
  /** lateMs: how late the worker's own heartbeat timer fired (diagnostic). */
  | { type: "heartbeat"; generation: string; lateMs?: number }
  | { type: "initError"; generation: string; value: string }
  | {
    type: "result";
    generation: string;
    id: number;
    contextId: string;
    ok: boolean;
    value: unknown;
  }
  | {
    type: "register";
    generation: string;
    handlerId: string;
    registration: HandlerRegistration;
    contextId?: string;
  }
  | { type: "unregister"; generation: string; handlerId: string }
  | {
    type: "rpc";
    generation: string;
    id: number;
    method: string;
    args: unknown[];
    pre: boolean;
    contextId: string;
  };

export class PluginContractError extends Error {
  constructor(readonly status: number, readonly code: string, detail: string) {
    super(detail);
    this.name = "PluginContractError";
  }
}
export class FsError extends PluginContractError {
  constructor(code: string, readonly effect: FsEffect = "none") {
    super(
      code === "fs_denied"
        ? 403
        : code === "fs_not_found"
        ? 404
        : code === "fs_too_large"
        ? 413
        : code === "fs_io_error"
        ? 500
        : 409,
      code,
      `Auxiliary filesystem operation failed (${code}); target effect: ${effect}.`,
    );
  }
}

export function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PluginContractError(
      422,
      "invalid_plugin_value",
      `${label} must be an object`,
    );
  }
  return value as Record<string, unknown>;
}
export function stableId(value: unknown, label: string): string {
  if (
    typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value) ||
    value.length > 128
  ) {
    throw new PluginContractError(
      422,
      "invalid_plugin_id",
      `${label} must be a stable basename ID`,
    );
  }
  return value;
}
/** Preserve v2's directory identity, independently of new page/field/command keys. */
export function pluginId(value: unknown): string {
  const id = text(value, "plugin id");
  if (
    id === "." || id === ".." || /[/\\\0]/.test(id) ||
    new TextEncoder().encode(id).length > 255
  ) {
    throw new PluginContractError(
      422,
      "invalid_plugin_id",
      "plugin id must be a contained directory basename",
    );
  }
  return id;
}
export function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new PluginContractError(
      422,
      "invalid_plugin_value",
      `${label} must be a non-empty string`,
    );
  }
  return value;
}
export function uniqueStrings(value: unknown, label: string): string[] {
  if (
    !Array.isArray(value) ||
    value.some((v) => typeof v !== "string" || !v.trim()) ||
    new Set(value).size !== value.length
  ) {
    throw new PluginContractError(
      422,
      "invalid_plugin_value",
      `${label} must contain unique non-empty strings`,
    );
  }
  return value;
}
export function jsonValues(value: unknown): JsonValues {
  const root = record(value, "values");
  const seen = new Set<object>();
  function check(v: unknown): void {
    if (v === null || typeof v === "string" || typeof v === "boolean") return;
    if (typeof v === "number" && Number.isFinite(v)) return;
    if (typeof v !== "object" || seen.has(v)) {
      throw new PluginContractError(
        422,
        "invalid_plugin_value",
        "values must be finite acyclic JSON",
      );
    }
    seen.add(v);
    if (
      !Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype &&
      Object.getPrototypeOf(v) !== null
    ) {
      throw new PluginContractError(
        422,
        "invalid_plugin_value",
        "values must contain plain JSON objects",
      );
    }
    for (const item of Object.values(v)) check(item);
    seen.delete(v);
  }
  check(root);
  const encoded = JSON.stringify(root);
  if (new TextEncoder().encode(encoded).length > PLUGIN_LIMITS.controlBytes) {
    throw new PluginContractError(
      413,
      "plugin_payload_too_large",
      "plugin values exceed 1 MiB",
    );
  }
  return JSON.parse(encoded);
}
