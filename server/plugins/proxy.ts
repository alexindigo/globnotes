// SPDX-License-Identifier: LGPL-3.0-only

/** Shared proxy for the plugin-local endpoint namespace. Host controls live
 * under /_/api/plugin-host so plugin routes can never shadow them. */

import {
  BodyLimitError,
  type Context,
  HttpError,
} from "@pathfinder/pathfinder";
import {
  PLUGIN_LIMITS,
  type PluginHttpRequest,
  pluginId,
} from "./contracts.ts";
import { sanitizeRequestHeaders } from "./endpoints.ts";
import { advertisedEndpointMethods } from "./endpoint_table.ts";
import { state } from "../state.ts";
import { type ObservedClock, processClock } from "../observed_time.ts";
import type { VaultAuthorityLease } from "../auth/authority.ts";
import type { createInstanceAuth } from "../auth/middleware.ts";
import {
  guardedBufferedOutcome,
  ownsOutcomeResponse,
  protectPrivateResponse,
} from "../auth/http_policy.ts";
import { deliverAdmissionRefusals } from "../auth/admission_refusal.ts";
import { dispatchPluginHttp } from "./http_dispatch.ts";
import { routeServices } from "../vaults/route_adapters.ts";

async function proxyAdmitted(
  request: PluginProxyRequest,
  lease: VaultAuthorityLease,
  source?: PluginRouteSource,
) {
  lease.assertCurrent();
  const response = await proxyPluginEndpoint(request, undefined, lease, source);
  return ownsOutcomeResponse(response)
    ? response
    : await protectPrivateResponse(lease, response);
}

export function createIdentityPluginProxy(
  auth: ReturnType<typeof createInstanceAuth>,
  operation: "readVault" | "editNotes" = "readVault",
) {
  return async (request: PluginProxyRequest) =>
    await proxyAdmitted(request, await auth.lease(request._raw, operation));
}

/** Discovered plugin routes always carry the current caller into the Worker. */
export const proxyActivePluginEndpoint = deliverAdmissionRefusals(function (
  request: PluginProxyRequest,
  context: Context,
) {
  const lease = context.state.identityLease;
  if (!lease || !("viewer" in lease)) {
    throw new TypeError("Plugin proxy requires the admitted vault operation.");
  }
  return proxyAdmitted(request, lease, routeServices(context));
});

const textEncoder = new TextEncoder();
export const PLUGIN_BODY_ACQUISITION_MS = 30_000;
export interface PluginProxyRequest {
  method: string;
  params: Record<string, unknown>;
  query: URLSearchParams;
  headers: Headers;
  _raw: Request;
  body: { stream: ReadableStream<Uint8Array> | null };
}
type PluginRouteSource = Pick<typeof state, "pluginEndpoints" | "plugins">;
/** Main has already removed deployment prefix; local captures stay encoded. */
export function encodedPluginPath(
  request: { params: Record<string, unknown>; _raw: Request },
): { id: string; path: string } {
  const pathname = new URL(request._raw.url).pathname;
  const namespace = "/_/api/plugins/";
  if (!pathname.startsWith(namespace)) throw new HttpError(404, "Not Found");
  const slash = pathname.indexOf("/", namespace.length);
  const encodedId = pathname.slice(
    namespace.length,
    slash < 0 ? undefined : slash,
  );
  let id: string;
  try {
    id = pluginId(decodeURIComponent(encodedId));
  } catch {
    throw new HttpError(404, "Not Found");
  }
  if (id !== String(request.params.id)) throw new HttpError(404, "Not Found");
  return { id, path: slash < 0 ? "/" : pathname.slice(slash) };
}
function localLookup<T>(lookup: () => T): T {
  try {
    return lookup();
  } catch (error) {
    if (error instanceof URIError) {
      throw new HttpError(400, "Malformed encoded plugin path");
    }
    throw error;
  }
}

/** Proxy one HTTP request to the owning service worker. `localPath` is the
 * plugin-local path ("" for the plugin root). */
export async function proxyPluginEndpoint(
  request: PluginProxyRequest,
  _localPath?: string,
  lease?: VaultAuthorityLease,
  source: PluginRouteSource = state,
): Promise<Response> {
  const { id, path } = encodedPluginPath(request);
  const endpoints = source.pluginEndpoints;
  if (!endpoints) throw new HttpError(404, "Not Found");
  const admission = localLookup(() =>
    endpoints.admit(id, request.method as PluginHttpRequest["method"], path)
  );
  if (admission.kind === "not-found" || admission.kind === "unavailable") {
    throw new HttpError(404, "Not Found");
  }
  if (admission.kind === "method-miss") {
    return Response.json({ detail: "Method Not Allowed" }, {
      status: 405,
      headers: {
        allow: advertisedEndpointMethods(admission.allowed).join(", "),
      },
    });
  }
  const body = await readBodyBytes(request);
  lease?.assertCurrent();
  const envelope: PluginHttpRequest = {
    method: request.method as PluginHttpRequest["method"],
    path,
    params: {},
    query: [...request.query.entries()],
    headers: sanitizeRequestHeaders(request.headers),
    body,
  };
  return await dispatchPluginHttp(
    lease,
    (dispatch) =>
      endpoints.invoke(admission, envelope, lease?.viewer, dispatch),
    (outcome, unknown) => {
      if (outcome.kind === "unavailable" || outcome.kind === "not-found") {
        // A pre-post retirement is 404; a failure after posting is not proof
        // of a missing route or an unapplied effect.
        throw new HttpError(404, "Not Found");
      }
      if (outcome.kind === "method-miss") {
        const allowed = advertisedEndpointMethods(outcome.allowed).join(", ");
        return Response.json(
          { detail: "Method Not Allowed" },
          { status: 405, headers: { allow: allowed } },
        );
      }
      const { response } = outcome;
      // Worker messages own plain ArrayBuffers (the host receives a clone).
      const bytes = response.body.length
        ? response.body as Uint8Array<ArrayBuffer>
        : null;
      const init = { status: response.status, headers: response.headers };
      return lease && unknown
        ? guardedBufferedOutcome(
          lease,
          bytes,
          init,
          () =>
            Response.json(unknown, {
              status: 500,
              headers: { "cache-control": "no-store" },
            }),
        )
        : new Response(bytes, init);
    },
  );
}

/** Host-owned HEAD: never invokes plugin code — answers from the declared
 * method table (GET present ⇒ 200 with no body; otherwise 404). */
export function headPluginEndpoint(
  request: { params: Record<string, unknown>; _raw: Request },
  _localPath?: string,
  source: PluginRouteSource = state,
): Response {
  const { id, path } = encodedPluginPath(request);
  const endpoints = source.pluginEndpoints;
  const runtime = source.plugins?.runtime;
  if (!endpoints || !runtime?.isEnabled(id)) {
    throw new HttpError(404, "Not Found");
  }
  const allowed = localLookup(() => endpoints.allowedMethods(id, path));
  if (!allowed?.includes("GET")) throw new HttpError(404, "Not Found");
  return new Response(null, { status: 200 });
}

/** Host-owned OPTIONS: the declared method table plus HEAD/OPTIONS. */
export function optionsPluginEndpoint(
  request: { params: Record<string, unknown>; _raw: Request },
  _localPath?: string,
  source: PluginRouteSource = state,
): Response {
  const { id, path } = encodedPluginPath(request);
  const endpoints = source.pluginEndpoints;
  const runtime = source.plugins?.runtime;
  if (!endpoints || !runtime?.isEnabled(id)) {
    throw new HttpError(404, "Not Found");
  }
  const allowed = localLookup(() => endpoints.allowedMethods(id, path));
  if (!allowed) throw new HttpError(404, "Not Found");
  return new Response(null, {
    status: 204,
    headers: { allow: advertisedEndpointMethods(allowed).join(", ") },
  });
}

/** The acquisition deadline is observed time (server/observed_time.ts). */
export async function readBodyBytes(
  request: {
    body: { stream: ReadableStream<Uint8Array> | null };
    _raw?: Request;
  },
  clock: ObservedClock = processClock,
): Promise<Uint8Array> {
  const signal = request._raw?.signal;
  if (signal?.aborted) {
    throw new HttpError(400, "Plugin request body acquisition aborted");
  }
  const stream = request.body.stream;
  if (stream === null) return new Uint8Array(0);
  const reader = stream.getReader();
  const deadline = clock.now() + PLUGIN_BODY_ACQUISITION_MS;
  let rejection!: (error: HttpError) => void;
  const interrupted = new Promise<never>((_, reject) => {
    rejection = reject;
  });
  interrupted.catch(() => undefined);
  let failure: HttpError | undefined;
  const stop = (error: HttpError) => {
    if (failure) return;
    failure = error;
    rejection(error);
    // Cancellation is best-effort; hostile sources may never settle cancel().
    try {
      reader.cancel(error).catch(() => undefined);
    } catch { /* already released */ }
  };
  const abort = () =>
    stop(new HttpError(400, "Plugin request body acquisition aborted"));
  const timer = clock.deadlineAt(
    deadline,
    () =>
      stop(
        new HttpError(408, "Plugin request body acquisition deadline exceeded"),
      ),
  );
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  let bytes = new Uint8Array(0), count = 0;
  try {
    for (;;) {
      if (clock.now() >= deadline) {
        stop(
          new HttpError(
            408,
            "Plugin request body acquisition deadline exceeded",
          ),
        );
      }
      if (failure) throw failure;
      const result = await Promise.race([reader.read(), interrupted]);
      if (failure) throw failure;
      if (clock.now() >= deadline) {
        stop(
          new HttpError(
            408,
            "Plugin request body acquisition deadline exceeded",
          ),
        );
        throw failure!;
      }
      if (result.done) break;
      const chunk = result.value;
      if (!(chunk instanceof Uint8Array)) {
        throw new HttpError(400, "Invalid plugin request body chunk");
      }
      const next = count + chunk.byteLength;
      if (next > PLUGIN_LIMITS.httpBytes) {
        stop(
          new HttpError(
            413,
            "plugin endpoint request exceeds the 16 MiB bound",
          ),
        );
        throw failure!;
      }
      if (next > bytes.byteLength) {
        const capacity = Math.min(
          PLUGIN_LIMITS.httpBytes,
          Math.max(next, bytes.byteLength ? bytes.byteLength * 2 : 64 * 1024),
        );
        const owned = new Uint8Array(capacity);
        owned.set(bytes.subarray(0, count));
        bytes = owned;
      }
      bytes.set(chunk, count);
      count = next;
    }
    return bytes.subarray(0, count);
  } catch (error) {
    if (error instanceof HttpError) {
      stop(error);
      throw error;
    }
    if (error instanceof BodyLimitError) {
      try {
        reader.cancel(error).catch(() => undefined);
      } catch { /* errored stream */ }
      throw error;
    }
    const failed = new HttpError(400, "Plugin request body stream failed");
    stop(failed);
    throw failed;
  } finally {
    timer();
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

export function jsonBytes(value: unknown): Uint8Array {
  return textEncoder.encode(JSON.stringify(value));
}
