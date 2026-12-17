// SPDX-License-Identifier: LGPL-3.0-only

/** Deferred plugin action requests (ctx.actions.request /
 * ctx.files.requestWrite). Acceptance-only: request() resolves with a
 * receipt ID, never with completion. Execution is scheduled outside the
 * currently executing handler, outcomes are correlated receipts, and the
 * causal chain is bounded to stop accidental infinite loops. */

import { type ActionReceipt, PLUGIN_LIMITS } from "./contracts.ts";
import { createUuid } from "../../shared/uuid.ts";
import {
  classifyWriteTarget,
  type ForeignVaultRoots,
  projectActionReceipt,
  requesterAuthority,
} from "./lifecycle.ts";
import type { PluginManifest } from "./manifest.ts";
import type { NoteOperations } from "../notes/operations.ts";
import type { PluginRuntime } from "./runtime.ts";
import type { ReleaseOutcome } from "./execution_context.ts";
import { parseBase, parseOnStale } from "../hub/gate.ts";
import type { ReservedRoots } from "../hub/reserved_roots.ts";
import { baseRequired } from "./errors.ts";

/** Actions a plugin may request (the writer registry in
 * tests/hub_gate_contract_test.ts lists each with its base contract). */
export const PLUGIN_ACTIONS = [
  "create",
  "save",
  "rename",
  "delete",
  "file-write",
] as const;

export interface ActionAdapters {
  operations: NoteOperations;
  runtime(): PluginRuntime | null;
  vaultPath: string;
  statePath: string;
  reservedRoots?: ReservedRoots;
  foreignVaultRoots?: ForeignVaultRoots;
  limits?: { receipts?: number; causalDepth?: number };
}

interface ActionContext {
  viewer?: import("../auth/authority.ts").ViewerAuthority;
  retain?(): { current(): boolean; release(): void };
  generationCurrent?(): boolean;
  pluginId: string;
  generation: string;
  causalParent?: string;
  causalDepth: number;
  current(): boolean;
  release: Promise<ReleaseOutcome>;
  generationRetired: Promise<void>;
}

interface ReceiptRing {
  generation: string;
  receipts: ActionReceipt[];
  manifest: PluginManifest;
  current(): boolean;
  retired: boolean;
}

export class PluginActions {
  readonly #rings = new Map<string, ReceiptRing>();
  readonly #adapters: ActionAdapters;
  readonly #receiptLimit: number;
  readonly #causalLimit: number;
  readonly #pendingLimit: number;
  readonly #pending = new Set<Promise<void>>();
  #retired = false;
  #closing?: Promise<void>;

  constructor(adapters: ActionAdapters) {
    this.#adapters = adapters;
    this.#receiptLimit = adapters.limits?.receipts ??
      PLUGIN_LIMITS.completedReceipts;
    this.#causalLimit = adapters.limits?.causalDepth ??
      PLUGIN_LIMITS.causalDepth;
    this.#pendingLimit = PLUGIN_LIMITS.queuedJobs;
  }

  /** Host-only aggregate observability; no receipt bodies or SDK surface. */
  retentionCounts(): { rings: number; receipts: number; unfinished: number } {
    const receipts = [...this.#rings.values()].flatMap((ring) => ring.receipts);
    return {
      rings: this.#rings.size,
      receipts: receipts.length,
      unfinished:
        receipts.filter((receipt) =>
          ["accepted", "running"].includes(receipt.status)
        ).length,
    };
  }

  /** Acceptance-only admission. Throws synchronously for invalid actions or
   * an exceeded causal chain (visible to the requesting handler). */
  request(
    manifest: PluginManifest,
    action: string,
    args: unknown,
    ctx: ActionContext,
  ): { requestId: string } {
    if (this.#retired) throw new Error("Plugin action queue is retired");
    if (!(PLUGIN_ACTIONS as readonly string[]).includes(action)) {
      throw new Error(`unsupported action '${action}'`);
    }
    if (ctx.causalDepth + 1 > this.#causalLimit) {
      throw new Error(
        `plugin action causal chain exceeded ${this.#causalLimit} host-managed operations`,
      );
    }
    if (!ctx.current()) {
      throw new Error("plugin generation authority revoked");
    }
    ctx.viewer?.assertCurrent("editNotes");
    const authority = requesterAuthority(
      manifest,
      this.#adapters.vaultPath,
      this.#adapters.reservedRoots ?? this.#adapters.statePath,
      ctx.generation,
      ctx.current,
      ctx.viewer,
      this.#adapters.foreignVaultRoots,
    );
    const input = (args ?? {}) as Record<string, unknown>;
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("plugin action arguments must be an object");
    }
    for (const key of ["content", "newContent", "newPath", "fileRefs"]) {
      if (input[key] !== undefined && typeof input[key] !== "string") {
        throw new Error(`invalid plugin action ${key}`);
      }
    }
    if (
      input.fileRefs !== undefined &&
      !["move", "relink", "none"].includes(input.fileRefs as string)
    ) throw new Error("invalid attachment strategy");
    // Plugin contract 2: the base is one parameter for every write, checked
    // here for shape; a missing one fails the receipt with base_required.
    try {
      if (input.base !== undefined) parseBase(input.base);
      parseOnStale(input.onStale);
    } catch (error) {
      throw new Error(`invalid plugin action ${(error as Error).message}`);
    }
    if (
      action === "create" && input.base !== undefined &&
      (input.base as { kind?: unknown }).kind !== "absent"
    ) throw new Error('a create\'s base can only be {kind:"absent"}');
    if (action === "file-write") {
      classifyWriteTarget(
        manifest,
        this.#adapters.vaultPath,
        this.#adapters.reservedRoots ?? this.#adapters.statePath,
        input.path as string,
        this.#adapters.foreignVaultRoots,
      );
    } else {
      if (typeof input.path !== "string") {
        throw new Error("Note mutation requires a path");
      }
      const paths = [input.path.trim() + ".md"];
      if (typeof input.newPath === "string") {
        paths.push(input.newPath.trim() + ".md");
      }
      authority.authorize(paths);
    }
    const requestId = createUuid();
    const capturedArgs = structuredClone(args);
    if (action === "file-write") {
      const fileArgs = capturedArgs as Record<string, unknown>;
      const bytes = fileArgs.bytes instanceof Uint8Array
        ? fileArgs.bytes
        : new Uint8Array(fileArgs.bytes as ArrayBuffer);
      // Structured clone retains shared backing memory. The admitted write
      // needs its own bytes before the acceptance can reach the Worker.
      fileArgs.bytes = new Uint8Array(bytes);
    }
    const key = this.#key(manifest.id, ctx.generation);
    let ring = this.#rings.get(key);
    if (!ring) {
      ring = {
        generation: ctx.generation,
        receipts: [],
        manifest: structuredClone(manifest),
        current: ctx.generationCurrent ?? ctx.current,
        retired: false,
      };
      this.#rings.set(key, ring);
      const owned = ring;
      ctx.generationRetired.then(() => {
        owned.retired = true;
        this.#retireRing(key, owned);
      });
    }
    if (
      ring.receipts.filter((receipt) =>
        ["accepted", "running"].includes(receipt.status)
      ).length >= this.#pendingLimit
    ) throw new Error("plugin action admission capacity exhausted");
    const retained = ctx.retain?.();
    const captured = ctx;
    ctx = {
      ...captured,
      current: () =>
        !this.#retired && captured.current() &&
        (retained?.current() ?? true),
    };
    this.#record(manifest.id, ctx.generation, {
      requestId,
      status: "accepted",
    });
    // Schedule AFTER the currently executing handler finishes — a hook can
    // never synchronously await its own downstream hooks.
    const completion = Promise.resolve().then(async () => {
      try {
        const release = await ctx.release;
        if (release.status !== "settled" || !ctx.current()) {
          this.#finish(manifest, ctx, {
            requestId,
            status: "failed",
            error: {
              code: "plugin_generation_revoked",
              detail: "requester ended before execution; no effect was started",
            },
          });
          return;
        }
        await this.#execute(
          ring.manifest,
          action,
          capturedArgs,
          ctx,
          requestId,
        );
      } finally {
        retained?.release();
      }
    });
    this.#pending.add(completion);
    const settled = () => this.#pending.delete(completion);
    completion.then(settled, settled);
    return { requestId };
  }

  close(): Promise<void> {
    this.#retired = true;
    return this.#closing ??= Promise.allSettled(this.#pending).then(() => {
      this.#rings.clear();
    });
  }

  async #execute(
    manifest: PluginManifest,
    action: string,
    args: unknown,
    ctx: ActionContext,
    requestId: string,
  ): Promise<void> {
    const finish = (receipt: Omit<ActionReceipt, "requestId">) => {
      const full: ActionReceipt = { requestId, ...receipt };
      this.#finish(manifest, ctx, full);
    };
    if (!ctx.current()) {
      finish({
        status: "failed",
        error: {
          code: "plugin_generation_revoked",
          detail:
            "owner was disabled or replaced before execution; no effect was started",
        },
      });
      return;
    }
    this.#record(manifest.id, ctx.generation, { requestId, status: "running" });
    const origin = {
      viewer: ctx.viewer,
      origin: "plugin" as const,
      causalParent: ctx.causalParent ?? requestId,
      causalPlugin: manifest.id,
      causalDepth: ctx.causalDepth + 1,
    };
    try {
      const a = (args ?? {}) as Record<string, unknown>;
      const base = a.base === undefined ? undefined : parseBase(a.base);
      const onStale = parseOnStale(a.onStale);
      let result: unknown = null;
      const operationId = createUuid();
      const requester = requesterAuthority(
        manifest,
        this.#adapters.vaultPath,
        this.#adapters.reservedRoots ?? this.#adapters.statePath,
        ctx.generation,
        ctx.current,
        ctx.viewer,
        this.#adapters.foreignVaultRoots,
      );
      if (action === "create") {
        const note = await this.#adapters.operations.createNote(
          { path: a.path as string, content: a.content as string | undefined },
          origin,
          requester,
          operationId,
        );
        result = note;
      } else if (action === "save" || action === "rename") {
        const note = await this.#adapters.operations.updateNote(
          a.path as string,
          {
            newPath: a.newPath as string | undefined,
            newContent: a.newContent as string | undefined,
            base,
            onStale,
          },
          (a.fileRefs as string | undefined) ?? "none",
          origin,
          requester,
          operationId,
        );
        result = note;
      } else if (action === "delete") {
        await this.#adapters.operations.deleteNote(
          a.path as string,
          origin,
          requester,
          operationId,
          undefined,
          base,
        );
      } else if (action === "file-write") {
        const target = classifyWriteTarget(
          manifest,
          this.#adapters.vaultPath,
          this.#adapters.reservedRoots ?? this.#adapters.statePath,
          a.path as string,
          this.#adapters.foreignVaultRoots,
        );
        const bytes = a.bytes instanceof Uint8Array
          ? a.bytes
          : new Uint8Array(a.bytes as ArrayBuffer);
        if (!base) throw baseRequired(operationId);
        if (target.kind === "note") {
          const content = new TextDecoder().decode(bytes);
          result = base.kind === "absent"
            ? await this.#adapters.operations.createNote(
              { path: target.notePath, content },
              origin,
              requester,
              operationId,
              onStale,
            )
            : await this.#adapters.operations.updateNote(
              target.notePath,
              { newContent: content, base, onStale },
              "none",
              origin,
              requester,
              operationId,
            );
        } else {
          result = await this.#adapters.operations.writeExternalFile(
            target,
            bytes,
            origin,
            requester,
            operationId,
            base,
            onStale,
          );
        }
      }
      finish({ status: "completed", operationId, result });
    } catch (e) {
      const error = e as {
        code?: string;
        message?: string;
        operationId?: string;
      };
      if (error.code === "base_required") {
        this.#adapters.runtime()?.contractDiagnostic(
          manifest.id,
          "plugin_contract_2",
          `'${action}' without a base was refused: plugin contract 2 requires every write to state the version (or note text) it read`,
          { operationId: error.operationId, action },
        );
      }
      finish({
        status: error.code === "operation_partial" ? "partial" : "failed",
        operationId: error.operationId,
        error: {
          code: error.code ?? "plugin_action_failed",
          detail: error.message ?? "plugin action failed",
        },
      });
    }
  }

  #record(pluginId: string, generation: string, receipt: ActionReceipt): void {
    const ring = this.#rings.get(this.#key(pluginId, generation));
    if (!ring) return; // Retired generation storage is never recreated.
    const existing = ring.receipts.findIndex((r) =>
      r.requestId === receipt.requestId
    );
    if (existing >= 0) ring.receipts.splice(existing, 1);
    ring.receipts.push(receipt);
    const completed = ring.receipts.filter((value) =>
      !["accepted", "running"].includes(value.status)
    );
    for (
      const expired of completed.slice(
        0,
        Math.max(0, completed.length - this.#receiptLimit),
      )
    ) ring.receipts.splice(ring.receipts.indexOf(expired), 1);
    this.#retireRing(this.#key(pluginId, generation), ring);
  }
  #retireRing(key: string, ring: ReceiptRing): void {
    if (
      this.#rings.get(key) === ring && (ring.retired || !ring.current()) &&
      !ring.receipts.some((value) =>
        ["accepted", "running"].includes(value.status)
      )
    ) this.#rings.delete(key);
  }
  #key(pluginId: string, generation: string): string {
    return JSON.stringify([pluginId, generation]);
  }
  #finish(
    manifest: PluginManifest,
    ctx: ActionContext,
    receipt: ActionReceipt,
  ): void {
    this.#record(manifest.id, ctx.generation, receipt);
    if (!ctx.current()) return;
    try {
      ctx.viewer?.assertCurrent();
    } catch {
      return;
    }
    const disclosed = projectActionReceipt(
      manifest,
      this.#adapters.vaultPath,
      this.#adapters.reservedRoots ?? this.#adapters.statePath,
      receipt,
      this.#adapters.foreignVaultRoots,
    );
    try {
      this.#adapters.runtime()?.actionResult(
        manifest.id,
        ctx.generation,
        disclosed,
        {
          parentId: receipt.operationId ?? receipt.requestId,
          depth: ctx.causalDepth + 1,
        },
        ctx.viewer,
      );
    } catch { /* receipt remains queryable */ }
  }

  /** Generation-scoped receipt query: expired/old-generation receipts
   * return an explicit unavailable result, never a stale success. */
  result(
    pluginId: string,
    generation: string,
    requestId: string,
  ): ActionReceipt {
    const ring = this.#rings.get(this.#key(pluginId, generation));
    if (!ring || ring.retired || !ring.current()) {
      return {
        requestId,
        status: "unavailable",
        error: {
          code: "receipt_unavailable",
          detail: "receipt belongs to an expired generation or was evicted",
        },
      };
    }
    const receipt = ring.receipts.find((r) => r.requestId === requestId);
    if (receipt) {
      return projectActionReceipt(
        ring.manifest,
        this.#adapters.vaultPath,
        this.#adapters.reservedRoots ?? this.#adapters.statePath,
        receipt,
        this.#adapters.foreignVaultRoots,
      );
    }
    return {
      requestId,
      status: "unavailable",
      error: {
        code: "receipt_unavailable",
        detail: "receipt belongs to an expired generation or was evicted",
      },
    };
  }
}
