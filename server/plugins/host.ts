// SPDX-License-Identifier: LGPL-3.0-only

import * as path from "@std/path";
import { createUuid } from "../../shared/uuid.ts";
import { logger } from "../logger.ts";
import type { VaultOperation, ViewerAuthority } from "../auth/authority.ts";
import {
  createOwnershipScope,
  type OwnedResource,
  type OwnershipScope,
} from "../../shared/ownership.js";
import { createOperationLease } from "../operation_lease.ts";
import {
  assertPreparedDisclosure,
  bindPreparedDisclosure,
  type PreparedAuthorityRead,
  prepareDisclosure,
} from "../internal/authority_disclosure.ts";
import {
  type MonotonicScheduler,
  ObservedClock,
  processClock,
  STALL_WARNING_MS,
} from "../observed_time.ts";
import {
  pluginCodePath,
  type PluginManifest,
  workerPermissions,
} from "./manifest.ts";
import {
  AUXILIARY_MUTATIONS,
  type FsEffect,
  FsError,
  type HandlerRegistration,
  type HostMessage,
  HTTP_METHODS,
  type JsonValues,
  PLUGIN_LIMITS,
  PluginContractError,
  type PluginLimits,
  record,
  stableId,
  text,
  type WorkerMessage,
} from "./contracts.ts";
import {
  type ExecutionContext,
  executionContext,
  type ReleaseOutcome,
} from "./execution_context.ts";
import { compileEndpointTable } from "./endpoint_table.ts";
import {
  StartFailure,
  startFailure,
  type StartFailureKind,
} from "./start_policy.ts";
import {
  jobDeclaration,
  registrationDependencies,
  ServiceJobs,
} from "./service_jobs.ts";
import { METADATA_LIMITS, metadataQuery } from "../metadata/contracts.ts";
import {
  DRIVER_METHODS,
  type DriverInstanceSnapshot,
  validateDriverEnvelope,
} from "./driver_contract.ts";
import {
  canonicalScopes,
  NETWORK_LIMITS,
  type PermissionDeclaration,
  type Source,
  unionScopes,
} from "./network_contracts.ts";

const HEARTBEAT_MS = 250;
export const RETAINED_CONTINUATION_LIMIT = 128;
const fsMutations = new Set<string>(
  AUXILIARY_MUTATIONS.map((name) => `fs.${name}`),
);
function rpcOperation(method: string): VaultOperation {
  if (method === "data.save" || method.startsWith("permissions.")) {
    return "manageVault";
  }
  if (
    method === "actions.request" || method === "files.requestWrite" ||
    fsMutations.has(method)
  ) return "editNotes";
  if (
    [
      "search",
      "readNote",
      "listPaths",
      "readFile",
      "files.read",
      "pathPrefix",
      "resolvePath",
      "settings.read",
      "data.load",
      "actions.result",
      "metadata.get",
      "metadata.query",
      "fs.stat",
      "fs.realPath",
      "fs.readFile",
      "diagnostic",
    ].includes(method)
  ) return "readVault";
  throw new Error("unclassified viewer RPC");
}
/** A ready worker silent for longer than this (observed time) has failed. */
const HEARTBEAT_SILENCE_MS = 12 * HEARTBEAT_MS;
const WORKER_URL = new URL("./worker_entry.ts", import.meta.url);
export interface RpcAuthority {
  viewer?: ViewerAuthority;
  /** The filesystem owner reports the effect independently of its reply data. */
  reportFsEffect?(effect: FsEffect): void;
  retain?(): { current(): boolean; release(): void };
  generation: string;
  role: "render" | "service" | "driver";
  pre: boolean;
  /** Causal operation context of the currently executing handler, when the
   * handler was invoked with an OperationFact payload. */
  causal?: { parentId?: string; depth: number };
  current(): boolean;
  generationCurrent(): boolean;
  release: Promise<ReleaseOutcome>;
  /** Host-only lifetime signal, settled at authority retirement even when idle. */
  generationRetired: Promise<void>;
  /** Immutable installed-code/settings source of this activation. */
  source?: Source;
  /** Private transport receipt plus activation/initial-sync settlement. */
  receipt?: Promise<ReleaseOutcome>;
  readiness?: Promise<ReleaseOutcome>;
  /** Host-only read preparation; selector runs before the final transport fence. */
  prepareDisclosure?(prepare: () => unknown): PreparedAuthorityRead<unknown>;
  /** Queues only an opaque handle for this RPC's captured Worker destination. */
  disclose?(prepared: PreparedAuthorityRead<unknown>): void;
}
export interface InvocationOptions {
  viewer?: ViewerAuthority;
  generation?: string;
  causal?: { parentId?: string; depth: number };
  /** Best-effort post-commit offers: an independent bounded lane, not a
   * pre-hook (the handler may use ctx.fs). */
  lane?: "versioning";
  /** Host-only synchronous disclosure at actual dispatch, after FIFO waits. */
  prepareArgs?(): unknown[];
  /** Request-only authority; retained callback viewer rights are separate. */
  requestDispatch?: { assertCurrent(): void; posted(): void };
  /** Host-owned startup work, never supplied by a Worker or viewer. */
  serviceJob?: string;
}
export type RpcHandler = (
  method: string,
  args: unknown[],
  authority?: RpcAuthority,
) => Promise<unknown>;
/** Host-only, manager-admitted same-code replacement for one failed replica. */
export interface RenderRecoveryAdmission {
  readonly source?: Source;
  readonly effective: PermissionDeclaration;
  readonly writable?: boolean;
}
export interface HostOptions {
  /** Test seam for the watchdog and activation clock (observed time over this
   * scheduler). Call, receipt and disposal deadlines use the process clock. */
  liveness?: MonotonicScheduler;
  role?: "render" | "service" | "driver";
  mediatedRender?: boolean;
  /** Host-bound instance data, never secrets. Only used by the driver role. */
  instance?: DriverInstanceSnapshot;
  writable?: boolean;
  snapshot?: JsonValues;
  limits?: Partial<PluginLimits>;
  registrationChanged?(): void;
  /** Work admission/settlement changed; no Worker API. */
  settlementChanged?(): void;
  failed?(detail: string, failure: StartFailure): void;
  effective?: PermissionDeclaration;
  source?: Source;
  renderRecovery?(
    previous: RenderRecoveryAdmission,
  ): Promise<RenderRecoveryAdmission>;
}
export type WorkLane = "ordinary" | "guard" | "versioning" | "startup";
type InvocationLane = Exclude<WorkLane, "startup">;
export interface WorkLaneSummary {
  admitted: number;
  settled: number;
  pending: number;
  failures: number;
  lastFailure: {
    sequence: number;
    code:
      | "plugin_work_failed"
      | "plugin_work_deadline"
      | "plugin_work_cancelled";
  } | null;
}
export interface ServiceWorkSummary {
  generation: string;
  startup: { state: "pending" | "succeeded" | "failed" };
  ordinary: WorkLaneSummary;
  versioning: WorkLaneSummary;
  guard: WorkLaneSummary;
}
function workLanes() {
  const lane = () => ({
    summary: {
      admitted: 0,
      settled: 0,
      pending: 0,
      failures: 0,
      lastFailure: null,
    } as WorkLaneSummary,
    outstanding: new Set<number>(),
  });
  return { ordinary: lane(), versioning: lane(), guard: lane() };
}
/** One captured cohort. Only existing product deadlines can settle its work. */
export interface WorkSettlement {
  owner: object | undefined;
  pending: number;
  completion: Promise<void>;
  changed: Promise<void>;
  failure: string | null;
}
/** Host-local classification; normal handler errors settle, termination does not. */
class WorkTerminatedError extends Error {
  constructor(
    detail: string,
    readonly code: NonNullable<WorkLaneSummary["lastFailure"]>["code"] =
      "plugin_work_cancelled",
  ) {
    super(detail);
  }
}
interface Job {
  id: number;
  kind: "call" | "invoke" | "dispose";
  name: string;
  args: unknown[];
  /** Queue lane, independent of the actual invocation's restrictions. */
  guard: boolean;
  target?: Slot;
  resolve(value: unknown): void;
  reject(error: Error): void;
  /** Cancels the job's observed-time deadline. */
  timer: () => void;
  context?: ExecutionContext;
  invocation?: InvocationOptions;
}
interface ViewerSource {
  authority: ViewerAuthority;
  refusal?: Error;
}
interface Slot {
  worker: Worker;
  readonly generation: string;
  ready: boolean;
  usable: boolean;
  retired: boolean;
  generationRetired: Promise<void>;
  retireGeneration(): void;
  readonly source?: Source;
  exports: Set<string>;
  startIdentity: object;
  initialization: "pending" | "running" | "complete";
  /** The Worker was told to run plugin code. A service that was not is proven
   * to have had no effect; one that was told and stayed silent is not. */
  activated: boolean;
  /** The plugin's own startup failed; its cleanup may still be running. */
  failing: boolean;
  /** Tells the Worker to run plugin code, once. */
  activate(): void;
  heartbeatEstablished: boolean;
  lastHeartbeatReceipt: number | null;
  activationDeadline: number;
  steadyStartedAt: number | null;
  lastDispatch: number;
  /** FIFO lane: renders, observer invocations, commands — one at a time. */
  active: Job | null;
  /** Guard lane: pre-hook invocations never queue behind observers, so an
   * on-only plugin's slow/hanging handler cannot acquire blocking power.
   * The note-operation lock serializes operations, so at most one guard is
   * in flight per plugin. */
  activeGuard: Job | null;
  /** Versioning lane: one offer in flight per slot. */
  activeVersioning: Job | null;
  bootTimer?: () => void;
  /** The worker's own reported heartbeat lateness (diagnostic only). */
  lastWorkerLateMs: number | null;
  resolveReady(): void;
  rejectReady(error: Error): void;
  readyPromise: Promise<void>;
  startupSettlement: Promise<void>;
  background: ExecutionContext;
  contexts: Map<string, ExecutionContext>;
  resources: OwnershipScope;
  handlerContexts: Map<string, ExecutionContext>;
  custody: WeakMap<
    ExecutionContext,
    { owner: OwnershipScope; handle: OwnedResource<undefined> }
  >;
  permissions: PermissionDeclaration;
  receipts: Map<
    number,
    {
      sent: boolean;
      context: ExecutionContext;
      timer: () => void;
    }
  >;
}

/** One authoritative service/driver slot or a render pool. No call replay. */
export class PluginHost {
  readonly serviceJobs: ServiceJobs;
  readonly role: "render" | "service" | "driver";
  private readonly registry = new Map<string, HandlerRegistration>();
  private readonly viewerBindings = new WeakMap<ViewerAuthority, {
    port: ViewerAuthority;
    sources: ReadonlySet<ViewerSource>;
  }>();
  private readonly viewerRefusals = new WeakSet<Error>();
  get registrations(): ReadonlyMap<string, HandlerRegistration> {
    return new Map(
      [...this.registry].map((
        [id, descriptor],
      ) => [id, structuredClone(descriptor)]),
    );
  }
  readonly limits: PluginLimits;
  /** Watchdog and activation clock. */
  private readonly liveness: ObservedClock;
  /** Call, receipt and disposal deadlines. */
  private readonly clock: ObservedClock = processClock;
  private dispatches = 0;
  private slots: Slot[] = [];
  private queue: Job[] = [];
  /** Service guards have their own bounded pending admission, independent of FIFO. */
  private guardQueue: Job[] = [];
  /** Versioning offers have their own bounded pending admission. */
  private versioningQueue: Job[] = [];
  private sequence = 0;
  private stopped = false;
  private stopping = false;
  private failedDetail: string | null = null;
  private watchdog: (() => void) | null = null;
  private startIdentity?: object;
  /** False until construction is admitted; true while its new slot initializes. */
  private readonly renderRecoveries = new Map<object, boolean>();
  private readonly work = new Map<
    number,
    { owner: object | undefined; lane: WorkLane; completion: Promise<void> }
  >();
  private workChanged = Promise.withResolvers<void>();
  private lanes = workLanes();

  /** Value-free authoritative service observation, never live mutable state. */
  get workSummary(): ServiceWorkSummary | null {
    if (this.role !== "service" || !this.generation) return null;
    return structuredClone({
      generation: this.generation,
      startup: {
        state: this.slots.every((slot) => slot.steadyStartedAt !== null)
          ? "succeeded" as const
          : this.failedDetail || this.stopped || this.stopping
          ? "failed" as const
          : "pending" as const,
      },
      ordinary: this.lanes.ordinary.summary,
      versioning: this.lanes.versioning.summary,
      guard: this.lanes.guard.summary,
    });
  }

  private noteSettlement(): void {
    const previous = this.workChanged;
    this.workChanged = Promise.withResolvers<void>();
    previous.resolve();
    this.options.settlementChanged?.();
  }
  /** Internal, value-free observation; later admissions cannot extend this cohort. */
  settlement(
    lanes: readonly WorkLane[] = ["ordinary", "versioning"],
  ): WorkSettlement {
    const completions = [...this.work.values()].filter(({ owner, lane }) =>
      owner === this.startIdentity && lanes.includes(lane)
    ).map(({ completion }) => completion);
    if (lanes.includes("startup")) {
      completions.push(
        ...this.slots.filter((slot) => !slot.ready && !slot.retired).map(
          (slot) => slot.startupSettlement,
        ),
      );
    }
    const completion = Promise.all(completions).then(() => undefined);
    completion.catch(() => undefined);
    return {
      owner: this.startIdentity,
      pending: completions.length,
      completion,
      changed: this.workChanged.promise,
      failure: this.failedDetail ??
        (this.stopped || this.stopping ? "plugin host retired" : null),
    };
  }
  /** Await exactly the already-admitted cohort, not future callbacks or timers. */
  async settleWork(lanes?: readonly WorkLane[]): Promise<void> {
    const identity = this.startIdentity;
    const cohort = this.settlement(lanes);
    if (cohort.failure) throw new Error(cohort.failure);
    await cohort.completion;
    const failure = this.failedDetail ??
      (this.stopped || this.stopping || this.startIdentity !== identity
        ? "plugin host retired"
        : null);
    if (failure) throw new Error(failure);
  }

  constructor(
    readonly manifest: PluginManifest,
    private readonly vaultPath: string,
    private readonly rpc: RpcHandler,
    private readonly workerCount: number,
    private readonly options: HostOptions = {},
  ) {
    this.role = options.role ?? "render";
    this.liveness = options.liveness
      ? new ObservedClock(options.liveness)
      : processClock;
    this.limits = { ...PLUGIN_LIMITS, ...options.limits };
    this.serviceJobs = new ServiceJobs(() =>
      this.options.registrationChanged?.()
    );
    if (this.role === "render" && !manifest.entry) {
      throw new Error("render host requires a rendering entry");
    }
    if (this.role !== "render" && workerCount !== 1) {
      throw new Error(
        "service contributions require exactly one authoritative worker",
      );
    }
    if (this.role === "driver" && (!manifest.driver || !options.instance)) {
      throw new Error(
        "driver host requires a declared driver and a bound instance",
      );
    }
  }
  get generation(): string | null {
    return this.slots[0]?.generation ?? null;
  }
  /** Host-only bounded ownership observation, not an SDK capability. */
  get continuationCount(): number {
    return this.slots.reduce(
      (count, slot) => count + this.retainedCount(slot),
      0,
    );
  }
  private retainedCount(slot: Slot): number {
    return [...slot.contexts.values()].filter((context) => context.retained)
      .length;
  }
  /** Bind every context to its source viewers. A failed read fence retires
   * their retained resources, not a generation or an unrelated caller. */
  private bindViewer(
    first?: ViewerAuthority,
    second?: ViewerAuthority,
  ): ViewerAuthority | undefined {
    if (!first) return second && this.bindViewer(second);
    const bound = this.viewerBindings.get(first);
    if (!second || first === second) {
      if (bound) return bound.port;
      const port = this.viewerPort(new Set([{ authority: first }]));
      this.viewerBindings.set(first, this.viewerBindings.get(port)!);
      return port;
    }
    const left = this.viewerBindings.get(this.bindViewer(first)!)!;
    const right = this.viewerBindings.get(this.bindViewer(second)!)!;
    if (left === right) return left.port;
    return this.viewerPort(new Set([...left.sources, ...right.sources]));
  }
  private viewerPort(sources: ReadonlySet<ViewerSource>): ViewerAuthority {
    const assertCurrent = (operation: VaultOperation = "readVault") => {
      for (const source of sources) {
        if (source.refusal) throw source.refusal;
        try {
          source.authority.assertCurrent();
        } catch (error) {
          const refusal = error instanceof Error
            ? error
            : new Error("viewer authority revoked");
          source.refusal = refusal;
          this.viewerRefusals.add(refusal);
          for (const slot of this.slots) {
            for (const context of slot.contexts.values()) {
              const viewer = context.provenance.viewer;
              if (
                context.retained && context.open && viewer &&
                this.viewerBindings.get(viewer)?.sources.has(source)
              ) this.releaseContext(slot, context, true);
            }
          }
          throw refusal;
        }
      }
      // Loss of Edit/Admin alone must not retire a reader's resources.
      if (operation !== "readVault") {
        for (const source of sources) source.authority.assertCurrent(operation);
      }
    };
    const port: ViewerAuthority = Object.freeze({
      retained: sources.values().next().value!.authority.retained,
      assertCurrent,
      operation: (operation?: VaultOperation) => {
        assertCurrent();
        return createOperationLease("live", [() => {
          for (const source of sources) {
            if (source.refusal) throw source.refusal;
          }
          return undefined;
        }], [...sources].map(({ authority }) => authority.operation(operation)))
          .lease;
      },
      sessionCurrent: () =>
        [...sources].every(({ authority }) => authority.sessionCurrent()),
    });
    this.viewerBindings.set(port, { port, sources });
    return port;
  }
  private retainContext(
    slot: Slot,
    parent: ExecutionContext,
  ): ExecutionContext {
    if (!parent.open || !this.valid(slot) || this.stopping) {
      throw new Error("context closed");
    }
    const { viewer, pre, causal } = parent.provenance;
    if (!viewer && !pre && !causal.parentId && causal.depth === 0) {
      return slot.background;
    }
    viewer?.assertCurrent();
    if (this.retainedCount(slot) >= RETAINED_CONTINUATION_LIMIT) {
      throw new Error("continuation capacity exhausted");
    }
    const child = executionContext("continuation", parent.provenance);
    child.retained = true;
    this.ownContext(slot, parent, child, true);
    return child;
  }
  private ownContext(
    slot: Slot,
    parent: ExecutionContext,
    child: ExecutionContext,
    retained: boolean,
  ): void {
    // Reserve cleanup before publishing the child. Adoption into the generation
    // transfers custody: ordinary parent return must not retire a managed child.
    const handle = parent.resources.defer(() => {
      child.close({ status: "aborted" });
      return child.resources.releaseAll().then((report) =>
        report.throwIfFailed()
      );
    });
    const owner = retained ? slot.resources : parent.resources;
    const adopted = retained
      ? parent.resources.transfer(handle, owner)
      : handle;
    slot.custody.set(child, { owner, handle: adopted });
    child.resources.defer(() => {
      slot.contexts.delete(child.reference.id);
      slot.custody.delete(child);
      const registrations: string[] = [];
      for (const [id, context] of slot.handlerContexts) {
        if (context === child) {
          slot.handlerContexts.delete(id);
          this.registry.delete(id);
          registrations.push(id);
        }
      }
      slot.worker.postMessage(
        {
          type: "contextRetired",
          generation: slot.generation,
          contextId: child.reference.id,
        } satisfies HostMessage,
      );
      if (registrations.length) this.options.registrationChanged?.();
    });
    slot.contexts.set(child.reference.id, child);
  }
  private releaseContext(
    slot: Slot,
    context: ExecutionContext,
    aborted = false,
  ): void {
    context.close({ status: aborted ? "aborted" : "settled" });
    const custody = slot.custody.get(context);
    const releasing = custody
      ? custody.owner.release(custody.handle)
      : context.resources.releaseAll().then((report) => report.throwIfFailed());
    releasing.catch((error) =>
      logger.error(`plugin context cleanup failed: ${error}`)
    );
  }
  get generations(): readonly string[] {
    return this.slots.map((slot) => slot.generation);
  }
  get delegated(): PermissionDeclaration {
    return {
      network: unionScopes(
        ...this.slots.map((slot) => slot.permissions.network),
      ),
      imports: unionScopes(
        ...this.slots.map((slot) => slot.permissions.imports),
      ),
    };
  }
  get versioningPending(): number {
    return this.versioningQueue.length +
      this.slots.filter((slot) => slot.activeVersioning).length;
  }
  get available(): boolean {
    return !this.stopped && !this.stopping && !this.failedDetail &&
      this.slots.length > 0 && this.renderRecoveries.size === 0 &&
      this.slots.every((slot) => slot.ready);
  }
  get renderCapable(): boolean {
    return this.slots.some((slot) =>
      slot.usable && slot.exports.has("getSelectors") &&
      slot.exports.has("parseNode")
    );
  }
  async start(): Promise<void> {
    const identity = {};
    this.startIdentity = identity;
    this.stopped = false;
    this.stopping = false;
    this.failedDetail = null;
    this.lanes = workLanes();
    this.renderRecoveries.clear();
    const owned: Slot[] = [];
    this.slots = owned;
    try {
      // Each successful construction is cleanup-owned before constructing the next.
      for (let index = 0; index < this.workerCount; index++) {
        owned.push(this.spawn());
      }
      this.noteSettlement();
      this.watchdog = this.liveness.every(() => this.checkHeartbeats());
      await Promise.all(owned.map((slot) => slot.readyPromise));
      if (this.startIdentity !== identity) {
        throw new Error("plugin start owner retired");
      }
    } catch (error) {
      if (this.startIdentity === identity) this.stop();
      throw error;
    }
  }
  private valid(slot: Slot): boolean {
    return !this.stopped && !this.failedDetail && !slot.retired &&
      this.slots.includes(slot);
  }
  private livenessCurrent(slot: Slot, identity: object): boolean {
    return !this.stopping && this.startIdentity === identity &&
      slot.startIdentity === identity && this.valid(slot);
  }
  /** The original absolute budget also fences messages when timer delivery is late. */
  private activationExpired(slot: Slot, now = this.liveness.now()): boolean {
    if (!slot.ready && now >= slot.activationDeadline) {
      this.fail(
        slot,
        "plugin activation deadline exceeded",
        "plugin_work_failed",
        "start-limit",
      );
      return true;
    }
    return false;
  }
  private tryQualifySlot(slot: Slot, identity: object): void {
    if (!this.livenessCurrent(slot, identity) || slot.ready) return;
    const now = this.liveness.now();
    if (this.activationExpired(slot, now)) return;
    if (slot.initialization !== "complete" || !slot.heartbeatEstablished) {
      return;
    }
    slot.steadyStartedAt = now;
    slot.ready = true;
    slot.bootTimer?.();
    slot.bootTimer = undefined;
    slot.background.settle({ status: "settled" });
    slot.resolveReady();
    this.noteSettlement();
    this.pump();
  }
  private spawn(admission?: RenderRecoveryAdmission): Slot {
    const identity = this.startIdentity!;
    const entry = this.role === "driver"
      ? this.manifest.driver?.entry
      : this.role === "service"
      ? this.manifest.runtime.server
      : this.manifest.entry;
    const pluginUrl = entry
      ? path.toFileUrl(pluginCodePath(this.manifest.dir, entry)).href
      : undefined;
    const endpointsUrl = this.role === "service" && this.manifest.hasEndpoints
      ? path.toFileUrl(
        pluginCodePath(this.manifest.dir, "endpoints") + path.SEPARATOR,
      ).href
      : undefined;
    const permissions = workerPermissions(this.manifest, this.vaultPath, {
      role: this.role,
      mediatedRender: this.options.mediatedRender,
      writable: admission ? admission.writable : this.options.writable,
      effective: admission ? admission.effective : this.options.effective,
    });
    if (typeof permissions !== "object") {
      throw new Error("explicit Worker permissions are required");
    }
    const origin = this.liveness.now();
    const worker = new Worker(WORKER_URL, {
      type: "module",
      deno: {
        permissions,
      },
    });
    let constructed: Slot | undefined;
    try {
      let resolveReady!: () => void;
      let rejectReady!: (error: Error) => void;
      const readyPromise = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      // Replacement slots can fail before a consumer awaits the readiness promise.
      readyPromise.catch(() => undefined);
      const generationRetired = Promise.withResolvers<void>();
      const slot: Slot = {
        worker,
        generation: createUuid(),
        ready: false,
        usable: true,
        retired: false,
        generationRetired: generationRetired.promise,
        retireGeneration: generationRetired.resolve,
        source: admission?.source
          ? structuredClone(admission.source)
          : !admission && this.options.source
          ? structuredClone(this.options.source)
          : undefined,
        exports: new Set(),
        startIdentity: identity,
        initialization: "pending",
        activated: false,
        failing: false,
        activate: () => {
          if (slot.activated) return;
          slot.activated = true;
          worker.postMessage(
            {
              type: "init",
              generation: slot.generation,
              role: this.role,
              pluginUrl,
              endpointsUrl,
              hooks: this.manifest.hooks,
              snapshot: this.options.snapshot ?? {},
              context: slot.background.reference,
              permissionsSource: slot.source,
              ...(this.role === "driver"
                ? {
                  instance: this.options.instance,
                  driverCapabilities: this.manifest.driver!.capabilities,
                }
                : {}),
            } satisfies HostMessage,
          );
        },
        heartbeatEstablished: false,
        lastHeartbeatReceipt: null,
        lastWorkerLateMs: null,
        activationDeadline: origin + this.limits.activationMs,
        steadyStartedAt: null,
        lastDispatch: 0,
        active: null,
        activeGuard: null,
        activeVersioning: null,
        resolveReady,
        rejectReady,
        readyPromise,
        startupSettlement: readyPromise.then(() => undefined, () => undefined),
        background: executionContext("background", {
          pre: false,
          causal: { depth: 0 },
        }),
        contexts: new Map(),
        resources: createOwnershipScope(),
        handlerContexts: new Map(),
        custody: new WeakMap(),
        permissions: {
          network: canonicalScopes(permissions.net ?? false),
          imports: canonicalScopes(permissions.import ?? false),
        },
        receipts: new Map(),
      };
      constructed = slot;
      // Construction is synchronous host work: it cannot use up observed
      // activation time, so the budget always remains to be armed here.
      slot.bootTimer = this.liveness.deadlineAt(slot.activationDeadline, () => {
        slot.bootTimer = undefined;
        if (this.livenessCurrent(slot, identity)) {
          this.activationExpired(slot);
        }
      });
      worker.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
        if (!data || typeof data !== "object") {
          this.fail(
            slot,
            this.role === "driver"
              ? "driver_contract_violation"
              : "invalid worker envelope",
          );
          return;
        }
        if (!this.valid(slot) || data.generation !== slot.generation) return;
        if (this.role === "driver") {
          try {
            validateDriverEnvelope(data);
          } catch {
            this.fail(slot, "driver_contract_violation");
            return;
          }
        }
        if (data.type === "heartbeat") {
          if (
            !this.livenessCurrent(slot, identity) ||
            this.activationExpired(slot)
          ) return;
          const received = this.liveness.now();
          this.noteHeartbeat(slot, received, data.lateMs);
          slot.lastHeartbeatReceipt = received;
          slot.heartbeatEstablished = true;
          this.tryQualifySlot(slot, identity);
          return;
        }
        if (data.type === "prepared") {
          if (
            !this.livenessCurrent(slot, identity) ||
            this.activationExpired(slot)
          ) return;
          try {
            slot.activate();
          } catch {
            this.fail(slot, "plugin initialization envelope failed");
          }
          return;
        }
        if (data.type === "failing") {
          slot.failing = true;
          return;
        }
        if (data.type === "initError") {
          this.fail(
            slot,
            this.role === "driver"
              ? "driver activation failed"
              : `plugin failed to load: ${data.value}`,
          );
          return;
        }
        if (data.type === "ready") {
          if (
            !this.livenessCurrent(slot, identity) ||
            this.activationExpired(slot)
          ) return;
          if (
            !Array.isArray(data.exports) ||
            data.exports.some((name) => typeof name !== "string")
          ) {
            this.fail(slot, "invalid worker export descriptor");
            return;
          }
          // Validate malformed duplicates above, but never replace the first descriptor
          // or re-enter the direct initial-sync lane for another valid descriptor.
          if (slot.initialization !== "pending") return;
          slot.initialization = "running";
          slot.exports = new Set(data.exports);
          if (this.role === "service") {
            try {
              this.serviceJobs.seal(this.registry);
              compileEndpointTable(
                [...this.registry].filter(([, entry]) =>
                  entry.kind === "endpoint"
                ).map(([handlerId, entry]) => ({
                  handlerId,
                  descriptor: entry.definition,
                })),
              );
            } catch (error) {
              this.fail(
                slot,
                error instanceof Error
                  ? error.message
                  : "invalid endpoint table",
              );
              return;
            }
            const missing = this.manifest.hooks.filter((hook) =>
              hook.startsWith("pre-") &&
              ![...this.registrations.values()].some((r) =>
                r.kind === "hook" && r.id === hook
              )
            );
            if (missing.length) {
              this.fail(
                slot,
                `required pre-hook registration missing: ${missing.join(", ")}`,
              );
              return;
            }
            if (
              this.manifest.changes &&
              [...this.registry.values()].filter((r) => r.kind === "changes")
                  .length !== 1
            ) {
              this.fail(
                slot,
                "changes requires exactly one subscription before ready",
              );
              return;
            }
          }
          if (
            this.role === "driver" &&
            DRIVER_METHODS.some((method) =>
              ![...this.registry.values()].some((entry) =>
                entry.kind === "driver" && entry.id === method
              )
            )
          ) {
            this.fail(slot, "driver must serve every lifecycle method");
            return;
          }
          const initialized =
            this.role === "render" && slot.exports.has("onSync")
              ? this.enqueue(
                "call",
                "onSync",
                [],
                false,
                this.limits.serviceCallMs,
                slot,
                true,
              )
              : Promise.resolve();
          initialized.then(() => {
            if (
              !this.livenessCurrent(slot, identity) ||
              this.activationExpired(slot)
            ) return;
            slot.initialization = "complete";
            this.tryQualifySlot(slot, identity);
          }, (error) => {
            this.fail(
              slot,
              `plugin initial onSync failed: ${
                error instanceof Error
                  ? error.message
                  : "initial synchronization failed"
              }`,
            );
          });
          return;
        }
        if (data.type === "register") {
          try {
            if (typeof data.contextId !== "string") {
              throw new Error("invalid registration context");
            }
            const context = data.contextId === slot.background.reference.id
              ? slot.background
              : slot.contexts.get(data.contextId);
            if (context === slot.background && !context.open) {
              throw new Error("registration context is closed");
            }
            if (context !== slot.background) {
              // A continuation can retire after admission but before its
              // registration arrives. Refuse only that registration: the
              // Worker already has, or now receives, contextRetired.
              if (!context?.open) return;
              if (!context.retained) {
                throw new Error("registration context is not retained");
              }
              try {
                context.provenance.viewer?.assertCurrent();
              } catch {
                return;
              }
            }
            if (
              this.role === "render" || this.stopping ||
              this.registrations.has(data.handlerId)
            ) throw new Error("invalid handler registration lifetime");
            if (
              typeof data.handlerId !== "string" || data.handlerId.length > 128
            ) throw new Error("invalid handler identity");
            this.validateRegistration(data.registration);
            if (
              data.registration.kind === "job" &&
              slot.initialization !== "pending"
            ) throw new Error("job registration is sealed");
            if (
              data.registration.kind === "versioning" &&
              registrationDependencies(data.registration).length &&
              slot.initialization !== "pending"
            ) throw new Error("job dependencies are sealed");
            slot.handlerContexts.set(data.handlerId, context);
            this.registry.set(
              data.handlerId,
              structuredClone(data.registration),
            );
            this.options.registrationChanged?.();
          } catch (error) {
            this.fail(
              slot,
              error instanceof Error ? error.message : "invalid registration",
            );
          }
          return;
        }
        if (data.type === "unregister") {
          const removed = this.registrations.get(data.handlerId);
          const requiredJob = removed?.kind === "job" &&
            slot.initialization !== "pending" &&
            this.serviceJobs.required(removed.id);
          this.registry.delete(data.handlerId);
          const context = slot.handlerContexts.get(data.handlerId);
          if (context?.retained) this.releaseContext(slot, context);
          slot.handlerContexts.delete(data.handlerId);
          if (removed?.kind === "job" && !requiredJob && !this.stopping) {
            this.serviceJobs.remove(removed.id);
            this.cancelServiceWork(removed.id);
            this.pump();
          }
          this.options.registrationChanged?.();
          if (
            !this.stopping &&
            (requiredJob || removed?.kind === "driver" ||
              removed?.kind === "changes" ||
              removed?.kind === "hook" && removed.id.startsWith("pre-"))
          ) {
            this.fail(
              slot,
              requiredJob
                ? "required job registration disposed"
                : removed?.kind === "changes"
                ? "required changes registration disposed"
                : removed?.kind === "driver"
                ? "required driver registration disposed"
                : "required pre-hook registration disposed",
            );
          }
          return;
        }
        if (data.type === "result") {
          const job = slot.activeGuard?.id === data.id
            ? slot.activeGuard
            : slot.activeVersioning?.id === data.id
            ? slot.activeVersioning
            : slot.active;
          if (!job || job.id !== data.id) return;
          if (!job.context || job.context.reference.id !== data.contextId) {
            return;
          }
          job.context.close({ status: "settled" });
          job.context.resources.releaseAll().then((report) =>
            report.throwIfFailed()
          ).catch((error) =>
            logger.error(`plugin invocation cleanup failed: ${error}`)
          );
          slot.contexts.delete(job.context.reference.id);
          job.timer();
          if (slot.activeGuard?.id === data.id) slot.activeGuard = null;
          else if (slot.activeVersioning?.id === data.id) {
            slot.activeVersioning = null;
          } else slot.active = null;
          try {
            job.context.provenance.viewer?.assertCurrent();
            if (data.ok) job.resolve(data.value);
            else {
              job.reject(
                new Error(
                  this.role === "driver"
                    ? "driver handler failed"
                    : String(data.value),
                ),
              );
            }
          } catch (error) {
            job.reject(error as Error);
          }
          this.pump();
          return;
        }
        if (data.type === "rpcReceipt") {
          const receipt = slot.receipts.get(data.id);
          if (!receipt?.sent) return;
          receipt.timer();
          receipt.context.settle({ status: "settled" });
          slot.receipts.delete(data.id);
          return;
        }
        if (data.type === "rpc") {
          const filesystem = data.method.startsWith("fs.");
          const context = data.contextId === slot.background.reference.id
            ? slot.background
            : slot.contexts.get(data.contextId);
          const generationCurrent = () => this.valid(slot) && !this.stopping;
          if (data.method.startsWith("context.")) {
            try {
              if (!context?.open || !generationCurrent()) {
                throw new Error("context closed");
              }
              let value: unknown = null;
              if (data.method === "context.derive") {
                value = this.retainContext(slot, context).reference;
              } else if (data.method === "context.begin") {
                if (
                  !context.retained ||
                  [...slot.contexts.values()].some((child) =>
                    child.parentId === context.reference.id
                  )
                ) {
                  throw new Error(
                    "continuation is unavailable or already running",
                  );
                }
                context.provenance.viewer?.assertCurrent();
                const child = executionContext(
                  "invocation",
                  context.provenance,
                );
                child.parentId = context.reference.id;
                this.ownContext(slot, context, child, false);
                value = child.reference;
              } else if (data.method === "context.release") {
                if (!context.retained && !context.parentId) {
                  throw new Error("not a continuation");
                }
                this.releaseContext(slot, context);
              } else throw new Error("unknown context operation");
              worker.postMessage(
                {
                  type: "rpcResponse",
                  generation: slot.generation,
                  id: data.id,
                  ok: true,
                  value,
                } satisfies HostMessage,
              );
            } catch {
              worker.postMessage(
                {
                  type: "rpcResponse",
                  generation: slot.generation,
                  id: data.id,
                  ok: false,
                  value: "continuation admission refused",
                } satisfies HostMessage,
              );
            }
            return;
          }
          if (!context?.open || !generationCurrent()) {
            worker.postMessage(
              {
                type: "rpcResponse",
                generation: slot.generation,
                id: data.id,
                ok: false,
                value: "plugin invocation context is unavailable or closed",
                ...(filesystem
                  ? {
                    error: {
                      status: 409,
                      code: "fs_generation_revoked",
                      effect: "none" as const,
                    },
                  }
                  : {}),
              } satisfies HostMessage,
            );
            return;
          }
          const receiptRequired = [
            "permissions.declare",
            "permissions.requestAccess",
          ].includes(data.method);
          if (receiptRequired && slot.receipts.size >= this.limits.queuedJobs) {
            worker.postMessage(
              {
                type: "rpcResponse",
                generation: slot.generation,
                id: data.id,
                ok: false,
                value: "permission transport admission is full",
                error: { status: 503, code: "permission_admission_full" },
              } satisfies HostMessage,
            );
            return;
          }
          const receipt = receiptRequired
            ? executionContext("background", {
              pre: false,
              causal: { depth: 0 },
            })
            : undefined;
          if (receipt) {
            const timer = this.clock.deadline(NETWORK_LIMITS.receiptMs, () => {
              receipt.close({ status: "aborted" });
              slot.receipts.delete(data.id);
            });
            slot.receipts.set(data.id, {
              sent: false,
              context: receipt,
              timer,
            });
          }
          const generation = slot.generation, source = slot.source;
          const { viewer, pre, causal } = context.provenance;
          const sourceBinding = source ? { ...source } : undefined;
          let effect: FsEffect = "none";
          let viewerDenied: "read" | "operation" | undefined;
          const current = () => {
            // Source properties may be reentrant. All such inspection precedes
            // the final pure generation/context/destination checks.
            const sourceCurrent = !source ||
              (source.key === sourceBinding!.key &&
                source.revision === sourceBinding!.revision &&
                source.codeFingerprint === sourceBinding!.codeFingerprint &&
                source.settingsRevision === sourceBinding!.settingsRevision);
            if (
              !sourceCurrent || !generationCurrent() || !context.open ||
              slot.generation !== generation || slot.source !== source
            ) return false;
            if (viewer) {
              try {
                viewer.assertCurrent(rpcOperation(data.method));
              } catch (error) {
                viewerDenied = error instanceof Error &&
                    this.viewerRefusals.has(error)
                  ? "read"
                  : "operation";
                return false;
              }
            }
            return true;
          };
          // An in-flight filesystem operation still owes its effect outcome
          // after context retirement, but can no longer send result data.
          const transportCurrent = () =>
            generationCurrent() && (context.open || filesystem) &&
            slot.generation === generation && slot.source === source;
          const refusal = () =>
            filesystem
              ? new FsError(
                viewerDenied === "operation" && effect === "none"
                  ? "fs_denied"
                  : "fs_generation_revoked",
                effect,
              )
              : new Error("plugin operation denied");
          const post = worker.postMessage.bind(worker);
          const acknowledge = () => {
            const pending = slot.receipts.get(data.id);
            if (pending) pending.sent = true;
          };
          const failureMessage = (error: unknown): HostMessage => ({
            type: "rpcResponse",
            generation,
            id: data.id,
            ok: false,
            value: viewer
              ? "plugin operation denied"
              : error instanceof Error
              ? error.message
              : "host service failed",
            ...(error instanceof PluginContractError
              ? {
                error: {
                  status: error.status,
                  code: error.code,
                  ...(error instanceof FsError ? { effect: error.effect } : {}),
                },
              }
              : {}),
            receiptRequired,
          });
          const reportFailure = (error: unknown) => {
            if (!transportCurrent()) return;
            try {
              const permitted = current();
              if (filesystem) {
                if (error instanceof FsError) effect = error.effect;
                if (!permitted || !(error instanceof FsError)) {
                  error = refusal();
                }
              }
              post(failureMessage(error));
              acknowledge();
            } catch {
              if (current()) {
                this.fail(slot, "plugin RPC response transport failed");
              }
            }
          };
          // Issuance itself validates its witnesses. Admission refusal belongs
          // to this RPC too, not an uncaught Worker message-handler exception.
          try {
            const { lease: disclosureLease } = createOperationLease("live", [
              () => {
                if (!current()) {
                  throw refusal();
                }
              },
            ]);
            let preparedResult: PreparedAuthorityRead<unknown> | undefined;
            const postResult = bindPreparedDisclosure(
              disclosureLease,
              "live",
              (value) =>
                structuredClone(
                  {
                    type: "rpcResponse",
                    generation,
                    id: data.id,
                    ok: true,
                    value,
                    receiptRequired,
                  } satisfies HostMessage,
                ),
              ({ value }) => {
                post(value);
                return undefined;
              },
            );
            const authority: RpcAuthority = {
              viewer,
              reportFsEffect: filesystem
                ? (outcome) => effect = outcome
                : undefined,
              retain: () => {
                const child = this.retainContext(slot, context);
                return {
                  current: () => generationCurrent() && child.open,
                  release: () => {
                    if (child !== slot.background) {
                      this.releaseContext(slot, child);
                    }
                  },
                };
              },
              generation: slot.generation,
              role: this.role,
              // The originating host context determines protection, never a worker flag.
              pre,
              causal,
              current,
              generationCurrent,
              release: context.release,
              generationRetired: slot.generationRetired,
              source: slot.source,
              receipt: receipt?.release,
              readiness: slot.background.release,
              prepareDisclosure: (prepare) =>
                prepareDisclosure(disclosureLease, prepare),
              disclose: (prepared) => {
                assertPreparedDisclosure(disclosureLease, prepared);
                // Validation never unseals the value for this queue.
                preparedResult = prepared;
              },
            };
            Promise.resolve().then(() => {
              if (!current()) {
                throw refusal();
              }
              if (
                this.role === "driver" &&
                !["driver.secret", "driver.hint"].includes(data.method)
              ) {
                throw new Error("driver RPC is not available");
              }
              // The owner can refine this once it enters the actual effect path.
              if (fsMutations.has(data.method)) effect = "unknown";
              return this.rpc(data.method, data.args, authority);
            }).then(
              (value) => {
                if (transportCurrent()) {
                  postResult(
                    preparedResult ??
                      prepareDisclosure(disclosureLease, () => value),
                  );
                  acknowledge();
                }
              },
            ).catch(reportFailure);
          } catch (error) {
            reportFailure(error);
          }
        }
      };
      worker.onerror = (error) => {
        error.preventDefault();
        this.fail(
          slot,
          "plugin worker crashed; in-flight outcome unknown",
          "plugin_work_failed",
          "crashed",
        );
      };
      try {
        if (this.role === "service") {
          worker.postMessage(
            {
              type: "prepare",
              generation: slot.generation,
            } satisfies HostMessage,
          );
        } else slot.activate();
      } catch (error) {
        this.retireSlot(slot, "plugin initialization envelope failed");
        throw error;
      }
      return slot;
    } catch (error) {
      if (constructed) {
        this.retireSlot(
          constructed,
          "plugin construction or initialization failed",
        );
      } else worker.terminate();
      throw error;
    }
  }
  private validateRegistration(registration: HandlerRegistration) {
    const value = record(registration, "registration");
    if (this.role === "driver") {
      if (
        registration.kind !== "driver" ||
        !DRIVER_METHODS.includes(registration.id as never) ||
        registration.definition !== undefined ||
        Object.keys(value).some((key) => key !== "kind" && key !== "id") ||
        [...this.registry.values()].some((entry) =>
          entry.id === registration.id
        )
      ) {
        throw new Error("invalid driver lifecycle registration");
      }
      return;
    }
    if (registration.kind === "job") {
      const declared = jobDeclaration(registration.definition);
      if (
        declared.id !== registration.id ||
        [...this.registry.values()].some((entry) =>
          entry.kind === "job" && entry.id === declared.id
        )
      ) throw new Error("duplicate or invalid job identity");
    } else if (registration.kind === "hook") {
      if (!this.manifest.hooks.includes(registration.id as never)) {
        throw new Error("hook is not declared by this plugin");
      }
    } else if (registration.kind === "command") {
      stableId(registration.id, "command id");
      const definition = record(registration.definition, "command definition");
      if (definition.id !== registration.id || definition.target !== "server") {
        throw new Error(
          "server command definition has an invalid target or identity",
        );
      }
      text(definition.label, "command label");
      if (
        definition.context !== undefined &&
        !["app", "note", "editing"].includes(definition.context as string)
      ) throw new Error("unsupported command context");
      if (
        Object.keys(definition).some((key) =>
          !["id", "label", "target", "context", "description"].includes(key)
        )
      ) throw new Error("unsupported command property");
      if (
        [...this.registrations.values()].some((r) =>
          r.kind === "command" && r.id === registration.id
        )
      ) throw new Error("duplicate plugin command id");
    } else if (registration.kind === "endpoint") {
      const definition = record(registration.definition, "endpoint descriptor");
      if (
        !HTTP_METHODS.includes(definition.method as never) ||
        typeof definition.pattern !== "string" ||
        !definition.pattern.startsWith("/")
      ) throw new Error("invalid endpoint descriptor");
      if (
        [...this.registrations.values()].some((r) =>
          r.kind === "endpoint" && r.id === registration.id
        )
      ) throw new Error("duplicate endpoint descriptor");
      compileEndpointTable([
        ...[...this.registry].filter(([, entry]) => entry.kind === "endpoint")
          .map(([handlerId, entry]) => ({
            handlerId,
            descriptor: entry.definition,
          })),
        { handlerId: "tentative-endpoint", descriptor: definition },
      ]);
    } else if (registration.kind === "metadata-watch") {
      if (
        registration.id !== "metadata-watch" ||
        registration.definition !== undefined ||
        Object.keys(value).some((key) =>
          !["kind", "id", "query"].includes(key)
        ) ||
        [...this.registry.values()].filter((r) => r.kind === "metadata-watch")
            .length >= METADATA_LIMITS.watches
      ) {
        throw new Error("invalid or excess metadata watch");
      }
      metadataQuery(registration.query);
      return;
    } else if (registration.kind === "changes") {
      if (
        !this.manifest.changes || registration.id !== "changes" ||
        Object.keys(value).some((key) => key !== "kind" && key !== "id") ||
        [...this.registry.values()].some((r) => r.kind === "changes")
      ) throw new Error("invalid or duplicate changes subscription");
    } else if (registration.kind === "versioning") {
      registrationDependencies(registration);
      if (!this.manifest.versioning) {
        throw new Error("versioning is not declared by this plugin");
      }
      if (
        [...this.registrations.values()].some((r) => r.kind === "versioning")
      ) throw new Error("duplicate versioning handler");
    } else if (
      registration.kind !== "settings-change" &&
      registration.kind !== "action-result"
    ) throw new Error("unsupported registration kind");
    if (
      Object.keys(value).some((key) =>
        !["kind", "id", "definition"].includes(key)
      )
    ) throw new Error("unsupported registration property");
  }
  call(
    fn: string,
    args: unknown[],
    invocation: InvocationOptions = {},
  ): Promise<unknown> {
    if (this.role !== "render") {
      return Promise.reject(
        new Error(
          "service contributions require registered handler invocation",
        ),
      );
    }
    return this.enqueue(
      "call",
      fn,
      args,
      false,
      this.limits.serviceCallMs,
      undefined,
      false,
      invocation,
    );
  }
  /** Runtime calls once after source/delegation validation, before publishing ready. */
  admitServiceJobs(): void {
    if (this.role !== "service" || !this.available) {
      throw new Error("service job owner unavailable");
    }
    const declarations = this.serviceJobs.admit();
    for (const [id, handler] of declarations) {
      this.invoke(handler, [], false, this.limits.serviceCallMs, {
        generation: this.generation!,
        serviceJob: id,
      }).catch(() => {
        this.serviceJobs.transition(id, "failed", "plugin_job_failed");
        this.pump();
      });
    }
  }
  /** Remove retired startup invocations from the existing FIFO, not just status.
   * Closing their contexts fences late RPCs even if the Worker is draining. */
  private cancelServiceWork(id?: string): number {
    const matches = (job: Job) =>
      job.invocation?.serviceJob !== undefined &&
      (id === undefined || job.invocation.serviceJob === id);
    const cancel = (job: Job) => {
      job.timer();
      job.reject(new WorkTerminatedError("service job cancelled"));
    };
    const cancelled = this.queue.filter(matches);
    let count = cancelled.length;
    this.queue = this.queue.filter((job) => !matches(job));
    for (const job of cancelled) cancel(job);
    for (const slot of this.slots) {
      const job = slot.active;
      if (!job || !matches(job)) continue;
      job.context?.close({ status: "aborted" });
      if (job.context) slot.contexts.delete(job.context.reference.id);
      slot.active = null;
      cancel(job);
      count++;
    }
    return count;
  }
  invoke(
    handlerId: string,
    args: unknown[],
    pre = false,
    timeout = pre ? this.limits.preHookMs : this.limits.serviceCallMs,
    invocation: InvocationOptions = {},
  ): Promise<unknown> {
    if (!this.registrations.has(handlerId)) {
      return Promise.reject(new Error("plugin handler unavailable"));
    }
    if (invocation.generation && invocation.generation !== this.generation) {
      return Promise.reject(new Error("plugin target generation replaced"));
    }
    return this.enqueue(
      "invoke",
      handlerId,
      args,
      pre,
      timeout,
      undefined,
      false,
      invocation,
    );
  }
  private enqueue(
    kind: Job["kind"],
    name: string,
    args: unknown[],
    pre: boolean,
    timeout: number,
    target?: Slot,
    initialization = false,
    invocation?: InvocationOptions,
  ): Promise<unknown> {
    if (
      this.stopped || this.failedDetail || (this.stopping && kind !== "dispose")
    ) {
      return Promise.reject(
        new Error(this.failedDetail ?? "plugin host stopped"),
      );
    }
    if (
      this.role === "render" &&
      [...this.renderRecoveries.values()].some((admitted) => !admitted) &&
      !initialization &&
      kind !== "dispose"
    ) {
      return Promise.reject(
        new Error("render recovery pending; work was not admitted"),
      );
    }
    const guardLane = pre && this.role === "service";
    const versioningLane = !pre && this.role === "service" &&
      invocation?.lane === "versioning";
    if (versioningLane) {
      const bytes = (values: unknown[]) =>
        (values[0] as { bytes?: Uint8Array } | undefined)?.bytes?.byteLength ??
          0;
      const gap = () =>
        new PluginContractError(
          503,
          "plugin_versioning_gap",
          "versioning queue overflow; oldest pending committed version dropped",
        );
      while (
        this.versioningQueue.length && (
          this.versioningQueue.length >= this.limits.versioningQueue ||
          this.versioningQueue.reduce((sum, job) => sum + bytes(job.args), 0) +
                bytes(args) > this.limits.versioningQueueBytes
        )
      ) {
        const oldest = this.versioningQueue.shift()!;
        oldest.timer();
        oldest.reject(gap());
      }
      if (
        this.limits.versioningQueue < 1 ||
        bytes(args) > this.limits.versioningQueueBytes
      ) {
        return Promise.reject(gap());
      }
    }
    if (guardLane && this.guardQueue.length >= 1) {
      return Promise.reject(
        new PluginContractError(
          503,
          "plugin_guard_queue_full",
          "plugin guard queue is full",
        ),
      );
    }
    if (
      this.role !== "render" && !guardLane && !versioningLane &&
      this.queue.length >= this.limits.queuedJobs
    ) {
      return Promise.reject(
        new PluginContractError(
          503,
          "plugin_queue_full",
          "plugin service queue is full",
        ),
      );
    }
    if (
      this.role === "render" && !initialization && this.slots.length &&
      this.slots.every((slot) => slot.ready && !slot.usable)
    ) return Promise.reject(new Error("render synchronization unavailable"));
    const id = ++this.sequence;
    const owner = this.startIdentity;
    const lane: InvocationLane = guardLane
      ? "guard"
      : versioningLane
      ? "versioning"
      : "ordinary";
    const tracker = this.lanes[lane];
    let workSequence: number | undefined;
    const completion = Promise.withResolvers<void>();
    completion.promise.catch(() => undefined);
    const running = new Promise<unknown>((resolve, reject) => {
      const pendingQueue = () =>
        guardLane
          ? this.guardQueue
          : versioningLane
          ? this.versioningQueue
          : this.queue;
      const job: Job = {
        id,
        kind,
        name,
        args,
        guard: pre,
        target,
        invocation,
        resolve: (value) => {
          if (invocation?.serviceJob) {
            this.serviceJobs.transition(invocation.serviceJob, "succeeded");
          }
          resolve(value);
        },
        reject: (error) => {
          if (invocation?.serviceJob) {
            this.serviceJobs.transition(
              invocation.serviceJob,
              "failed",
              "plugin_job_failed",
            );
          }
          reject(error);
        },
        timer: this.clock.deadline(timeout, () => {
          if (invocation?.serviceJob) {
            this.serviceJobs.transition(
              invocation.serviceJob,
              "failed",
              "plugin_job_deadline",
            );
          }
          const pending = pendingQueue();
          const queued = pending.indexOf(job);
          if (queued >= 0) {
            pending.splice(queued, 1);
            job.reject(
              new WorkTerminatedError(
                "plugin call deadline exceeded while queued",
                "plugin_work_deadline",
              ),
            );
            this.pump();
            return;
          }
          const active = this.slots.find((slot) =>
            slot.active === job || slot.activeGuard === job ||
            slot.activeVersioning === job
          );
          if (active) {
            this.fail(
              active,
              "plugin call deadline exceeded; in-flight outcome unknown",
              "plugin_work_deadline",
              "call-limit",
            );
          }
        }),
      };
      if (this.role === "service") {
        workSequence = ++tracker.summary.admitted;
        tracker.outstanding.add(workSequence);
        tracker.summary.pending = tracker.outstanding.size;
      }
      if (initialization && target) this.dispatch(target, job);
      else {
        pendingQueue().push(job);
        this.pump();
      }
    });
    this.work.set(id, {
      owner,
      lane,
      completion: completion.promise,
    });
    const finish = (error?: unknown) => {
      this.work.delete(id);
      if (workSequence !== undefined) {
        tracker.outstanding.delete(workSequence);
        const summary = tracker.summary;
        summary.pending = tracker.outstanding.size;
        // Outstanding admissions, not completed holes, bound retained memory.
        summary.settled = tracker.outstanding.size
          ? Math.min(...tracker.outstanding) - 1
          : summary.admitted;
        if (error !== undefined) {
          summary.failures++;
          summary.lastFailure = {
            sequence: workSequence,
            code: error instanceof WorkTerminatedError
              ? error.code
              : "plugin_work_failed",
          };
        }
      }
      if (error instanceof WorkTerminatedError) completion.reject(error);
      else completion.resolve();
      this.noteSettlement();
    };
    running.then(() => finish(), finish);
    this.noteSettlement();
    return running;
  }
  private pump() {
    if (this.stopped || this.failedDetail) return;
    // Protection admission never inherits a blocked/full ordinary queue. One
    // active guard owns the lane until it settles; one pending guard may wait.
    if (this.role === "service" && this.guardQueue.length) {
      const job = this.guardQueue[0];
      const slot = job.target ??
        this.slots.find((candidate) =>
          candidate.ready && candidate.usable && !candidate.activeGuard
        );
      if (slot?.ready && slot.usable && !slot.activeGuard) {
        this.guardQueue.shift();
        this.dispatch(slot, job);
      }
    }
    if (this.role === "service" && this.versioningQueue.length) {
      const job = this.versioningQueue[0];
      const slot = job.target ??
        this.slots.find((candidate) =>
          candidate.ready && candidate.usable && !candidate.activeVersioning
        );
      if (
        slot?.ready && slot.usable && !slot.activeVersioning &&
        this.serviceJobs.eligible(job.name)
      ) {
        this.versioningQueue.shift();
        this.dispatch(slot, job);
      }
    }
    while (this.queue.length) {
      const job = this.queue[0];
      const slot = job.target
        ? job.target.ready && !job.target.active ? job.target : undefined
        : this.slots.filter((s) => s.ready && s.usable && !s.active).sort((
          a,
          b,
        ) => a.lastDispatch - b.lastDispatch)[0];
      if (!slot) return;
      this.queue.shift();
      this.dispatch(slot, job);
    }
  }
  private dispatch(slot: Slot, job: Job) {
    if (
      job.invocation?.generation &&
      job.invocation.generation !== slot.generation
    ) {
      job.timer();
      job.reject(new Error("plugin target generation replaced"));
      return;
    }
    // A retired owner or scrubbed candidate must never enter a Worker merely
    // because it was admitted while an earlier ordinary job was still running.
    let args: unknown[];
    const owner = job.kind === "invoke"
      ? slot.handlerContexts.get(job.name)
      : undefined;
    const registered = owner?.provenance;
    const viewer = this.bindViewer(registered?.viewer, job.invocation?.viewer);
    const sourceCause = job.invocation?.causal;
    const assertRegistration = () => {
      // Registration and all of its invocations share this slot's grants and source.
      if (
        job.kind === "invoke" &&
        (!owner?.open || slot.handlerContexts.get(job.name) !== owner)
      ) {
        throw new Error("plugin handler unavailable");
      }
    };
    try {
      assertRegistration();
      viewer?.assertCurrent();
      args = job.invocation?.prepareArgs?.() ?? job.args;
      // Inspect argument getters/clone before the final viewer fence and post.
      args = structuredClone(args);
      viewer?.assertCurrent();
      assertRegistration();
      job.invocation?.requestDispatch?.assertCurrent();
    } catch (error) {
      job.timer();
      job.reject(
        error instanceof Error ? error : new Error("disclosure failed"),
      );
      return;
    }
    job.context = executionContext(
      job.kind === "dispose" ? "disposal" : "invocation",
      {
        pre: job.guard || registered?.pre === true,
        viewer,
        causal: {
          parentId: sourceCause?.parentId ?? registered?.causal.parentId,
          depth: Math.max(
            sourceCause?.depth ?? 0,
            registered?.causal.depth ?? 0,
          ),
        },
      },
    );
    slot.contexts.set(job.context.reference.id, job.context);
    // pump owns lane eligibility; an admitted guard never supersedes another.
    if (job.guard && this.role === "service") {
      slot.activeGuard = job;
    } else if (
      this.role === "service" && job.invocation?.lane === "versioning"
    ) {
      slot.activeVersioning = job;
    } else {
      slot.active = job;
    }
    slot.lastDispatch = ++this.dispatches;
    if (job.invocation?.serviceJob) {
      this.serviceJobs.transition(job.invocation.serviceJob, "running");
    }
    const common = {
      generation: slot.generation,
      id: job.id,
      context: job.context.reference,
    };
    const message: HostMessage = job.kind === "invoke"
      ? {
        type: "invoke",
        ...common,
        handlerId: job.name,
        args,
        pre: job.context.provenance.pre,
      }
      : job.kind === "dispose"
      ? { type: "dispose", ...common }
      : { type: "call", ...common, fn: job.name, args };
    slot.worker.postMessage(message);
    job.invocation?.requestDispatch?.posted();
  }
  /** FIFO broadcast reserves every replica's sync boundary before later renders. */
  async syncAll(viewer?: ViewerAuthority): Promise<void> {
    const jobs = this.slots.filter((slot) => slot.exports.has("onSync")).map((
      slot,
    ) =>
      this.enqueue(
        "call",
        "onSync",
        [],
        false,
        this.limits.serviceCallMs,
        slot,
        false,
        { viewer },
      )
        .then(() => {
          slot.usable = true;
        }, (error) => {
          if (this.viewerRefusals.has(error)) return;
          slot.usable = false;
          logger.error(`plugin '${this.manifest.id}' onSync failed`);
        })
    );
    await Promise.all(jobs);
  }
  async respawnAll(): Promise<void> {
    this.stop();
    await this.start();
  }
  /** Exactly-once authority/resource retirement; no replacement can borrow it. */
  private retireSlot(
    slot: Slot,
    detail: string,
    code: NonNullable<WorkLaneSummary["lastFailure"]>["code"] =
      "plugin_work_cancelled",
    failure: Error = new Error(detail),
  ): void {
    if (slot.retired) return;
    slot.retired = true;
    if (this.role === "service") this.serviceJobs.cancel();
    slot.retireGeneration();
    slot.bootTimer?.();
    slot.bootTimer = undefined;
    slot.background.close({ status: "aborted" });
    for (const context of slot.contexts.values()) {
      context.close({ status: "aborted" });
    }
    slot.contexts.clear();
    slot.resources.retire();
    slot.resources.releaseAll().then((report) => report.throwIfFailed()).catch(
      (error) => logger.error(`plugin generation cleanup failed: ${error}`),
    );
    slot.handlerContexts.clear();
    for (const receipt of slot.receipts.values()) {
      receipt.timer();
      receipt.context.close({ status: "aborted" });
    }
    slot.receipts.clear();
    slot.worker.terminate();
    slot.rejectReady(failure);
    if (slot.active) {
      slot.active.timer();
      slot.active.reject(new WorkTerminatedError(detail, code));
      slot.active = null;
    }
    if (slot.activeGuard) {
      slot.activeGuard.timer();
      slot.activeGuard.reject(new WorkTerminatedError(detail, code));
      slot.activeGuard = null;
    }
    if (slot.activeVersioning) {
      slot.activeVersioning.timer();
      slot.activeVersioning.reject(new WorkTerminatedError(detail, code));
      slot.activeVersioning = null;
    }
    slot.ready = false;
    slot.usable = false;
  }
  private rejectQueued(
    detail: string,
    code: NonNullable<WorkLaneSummary["lastFailure"]>["code"] =
      "plugin_work_cancelled",
  ): void {
    for (
      const job of [
        ...this.queue.splice(0),
        ...this.guardQueue.splice(0),
        ...this.versioningQueue.splice(0),
      ]
    ) {
      job.timer();
      job.reject(new WorkTerminatedError(detail, code));
    }
  }
  private reportFailure(failure: StartFailure): void {
    try {
      this.options.registrationChanged?.();
    } catch (error) {
      logger.error(
        `plugin '${this.manifest.id}' failure invalidation failed: ${error}`,
      );
    }
    try {
      this.options.failed?.(failure.message, failure);
    } catch (error) {
      logger.error(
        `plugin '${this.manifest.id}' failure diagnostic failed: ${error}`,
      );
    }
  }
  private failRenderPool(failure: StartFailure): void {
    this.failedDetail = failure.message;
    this.stop();
    this.reportFailure(failure);
  }
  private async recoverRender(
    previous: Slot,
    identity: object | undefined,
    ticket: object,
  ): Promise<void> {
    const current = () =>
      this.startIdentity === identity && !this.stopped && !this.stopping &&
      this.renderRecoveries.has(ticket);
    let candidate: Slot | undefined;
    try {
      const captured: RenderRecoveryAdmission = {
        source: previous.source,
        effective: structuredClone(previous.permissions),
        writable: this.options.writable,
      };
      const admitted = this.options.renderRecovery
        ? await this.options.renderRecovery(captured)
        : captured;
      if (!current()) return;
      candidate = this.spawn(admitted);
      if (!current()) {
        this.retireSlot(candidate, "render recovery retired before admission");
        return;
      }
      this.slots.push(candidate);
      this.renderRecoveries.set(ticket, true);
      this.noteSettlement();
      await candidate.readyPromise;
      if (!current()) {
        this.retireSlot(
          candidate,
          "render recovery superseded before readiness",
        );
      }
    } catch (error) {
      if (candidate) {
        const index = this.slots.indexOf(candidate);
        if (index >= 0) this.slots.splice(index, 1);
        this.retireSlot(candidate, "render recovery failed");
      }
      if (current()) {
        this.failRenderPool(startFailure(error, "render recovery failed"));
      }
    } finally {
      this.renderRecoveries.delete(ticket);
      this.noteSettlement();
      if (
        this.startIdentity === identity && !this.stopped && !this.failedDetail
      ) {
        this.pump();
        this.options.registrationChanged?.();
      }
    }
  }
  private fail(
    slot: Slot,
    detail: string,
    code: NonNullable<WorkLaneSummary["lastFailure"]>["code"] =
      "plugin_work_failed",
    kind: StartFailureKind = "plugin-error",
  ) {
    if (!this.valid(slot)) return;
    const failure = new StartFailure(
      detail,
      slot.failing ? "plugin-error" : kind,
      slot.activated,
    );
    const recoverable = this.role === "render" && slot.ready;
    const identity = this.startIdentity;
    if (this.role === "render") this.slots.splice(this.slots.indexOf(slot), 1);
    this.retireSlot(slot, detail, code, failure);
    if (this.role !== "render") {
      this.failedDetail = detail;
      this.watchdog?.();
      this.watchdog = null;
      this.registry.clear();
      this.rejectQueued(detail, code);
      this.reportFailure(failure);
      this.noteSettlement();
    } else {
      this.rejectQueued(
        "worker generation replaced; queued work was not replayed",
      );
      if (!recoverable) {
        this.failRenderPool(failure);
        return;
      }
      const ticket = {};
      this.renderRecoveries.set(ticket, false);
      // Old authority and work are already dead before the first recovery await.
      this.recoverRender(slot, identity, ticket).catch((error) => {
        if (this.startIdentity === identity && !this.stopped) {
          this.failRenderPool(
            new StartFailure(
              `render recovery callback failed: ${error}`,
              "refused",
            ),
          );
        }
      });
    }
  }
  /** Diagnostic only: a heartbeat after a long gap says whether the worker
   * itself was late (its own timer) or its delivery was. */
  private noteHeartbeat(slot: Slot, received: number, lateMs: unknown) {
    slot.lastWorkerLateMs =
      typeof lateMs === "number" && Number.isFinite(lateMs) ? lateMs : null;
    if (slot.lastHeartbeatReceipt === null) return;
    const gap = received - slot.lastHeartbeatReceipt;
    if (gap < STALL_WARNING_MS) return;
    logger.warning(
      `plugin '${this.manifest.id}' ${this.role} worker heartbeat arrived after ${
        Math.round(gap)
      } ms of observed time; the worker reported its own timer ${
        slot.lastWorkerLateMs ?? "unknown"
      } ms late`,
    );
  }
  private checkHeartbeats() {
    for (const slot of [...this.slots]) {
      for (const context of [...slot.contexts.values()]) {
        if (!context.retained || !context.open) continue;
        try {
          context.provenance.viewer?.assertCurrent();
        } catch { /* the viewer owner retired its resources */ }
      }
      if (this.role !== "render" && this.failedDetail) return;
      if (!this.livenessCurrent(slot, slot.startIdentity)) continue;
      if (!slot.ready) {
        this.activationExpired(slot);
        continue;
      }
      const age = this.liveness.now() -
        Math.max(slot.steadyStartedAt!, slot.lastHeartbeatReceipt!);
      if (age > HEARTBEAT_SILENCE_MS) {
        const stalls = this.liveness.stalls;
        logger.warning(
          `plugin '${this.manifest.id}' ${this.role} worker sent no heartbeat for ${
            Math.round(age)
          } ms of observed time (bound ${HEARTBEAT_SILENCE_MS} ms; last worker-reported lateness ${
            slot.lastWorkerLateMs ?? "none"
          } ms; last discounted host stall ${
            stalls.last === null
              ? "none"
              : `${Math.round(stalls.last.gapMs)} ms, ${
                Math.round(this.liveness.now() - stalls.lastAt!)
              } ms ago`
          })`,
        );
        this.fail(
          slot,
          "worker heartbeat timeout; in-flight outcome unknown",
          "plugin_work_failed",
          "silent",
        );
      }
    }
  }
  async dispose(): Promise<{ unfinished: number; errors: unknown[] }> {
    this.stopping = true;
    this.serviceJobs.cancel();
    const cancelledJobs = this.cancelServiceWork();
    for (const slot of this.slots) {
      slot.retireGeneration();
      slot.background.close({ status: "aborted" });
      for (const context of slot.contexts.values()) {
        context.close({ status: "aborted" });
      }
    }
    const errors: unknown[] = [];
    const cancelled = [
      ...this.guardQueue.splice(0),
      ...this.versioningQueue.splice(0),
      ...this.queue.filter((job) => job.guard),
    ];
    this.queue = this.queue.filter((job) => !job.guard);
    for (const job of cancelled) {
      job.timer();
      job.reject(new Error("plugin guard owner disabled before execution"));
    }
    let unfinished = cancelled.length + cancelledJobs;
    // The disposal budget is observed time; hold the clock while polling.
    const holding = this.clock.hold();
    try {
      unfinished += await this.drain(
        this.clock.now() + this.limits.disposalMs,
        errors,
      );
    } finally {
      holding();
    }
    this.stop();
    return { unfinished, errors };
  }
  private async drain(deadline: number, errors: unknown[]): Promise<number> {
    let unfinished = 0;
    this.pump();
    for (const slot of this.slots) {
      if (slot.activeGuard) {
        slot.activeGuard.timer();
        slot.activeGuard.reject(new Error("plugin guard owner disabled"));
        slot.activeGuard = null;
        unfinished++;
      }
      if (slot.activeVersioning) {
        slot.activeVersioning.timer();
        slot.activeVersioning.reject(
          new Error("plugin versioning owner disabled"),
        );
        slot.activeVersioning = null;
        unfinished++;
      }
      while (
        (slot.active || this.queue.length) && this.clock.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (slot.active || this.queue.length) {
        unfinished += (slot.active ? 1 : 0) + this.queue.length;
        continue;
      }
      if (slot.ready && !this.failedDetail) {
        try {
          const result = await this.enqueue(
            "dispose",
            "",
            [],
            false,
            Math.max(1, deadline - this.clock.now()),
            slot,
          ) as { errors: unknown[] };
          errors.push(...result.errors);
        } catch {
          errors.push("plugin disposal failed or exceeded its deadline");
        }
      }
    }
    return unfinished;
  }
  stop(): void {
    this.startIdentity = undefined;
    this.stopped = true;
    this.watchdog?.();
    this.watchdog = null;
    this.renderRecoveries.clear();
    for (const slot of this.slots) {
      this.retireSlot(slot, "plugin host stopped");
    }
    this.rejectQueued("plugin host stopped");
    this.slots = [];
    this.registry.clear();
    this.noteSettlement();
  }
}
