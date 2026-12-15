// SPDX-License-Identifier: LGPL-3.0-only
import { HttpError } from "@pathfinder/pathfinder";
import { AdmissionRefusal } from "./admission_refusal.ts";
import { AccessLoginConflict } from "./access_login_conflict.ts";
import { createOwnershipScope } from "../../shared/ownership.js";
import { logger } from "../logger.ts";
import type {
  AuthorityVault,
  InstanceAuthorityLease,
  VaultAuthorityLease,
} from "./authority.ts";
import type { createInstanceAuth } from "./middleware.ts";
import { StoredConfigConflict } from "../config/file_store.ts";
import { IdentityRecoveryError } from "./bootstrap.ts";
import { IdentityTransactionUnavailable } from "./transaction_outcome.ts";
import {
  CredentialInputError,
  identity,
  IdentityStateError,
} from "./records.ts";
import { AuthenticationError } from "./sessions.ts";

export const targetNotFound = () =>
  new HttpError(404, "Not Found", { "Cache-Control": "no-store" });

/** Only callers with live vault visibility get receipt validation details. */
export function assertReceiptId(
  input: unknown,
  exactOnly: boolean,
  detail: string,
): asserts input is string {
  if (identity(input)) return;
  throw exactOnly ? targetNotFound() : new HttpError(422, detail);
}

/** Prepared owners issue response bodies; only translate their safe failures. */
export function identityHttp<
  Args extends unknown[],
  Output extends Response | Promise<Response>,
>(handle: (...args: Args) => Output) {
  return async (...args: Args): Promise<Response> => {
    try {
      return await handle(...args);
    } catch (error) {
      if (error instanceof AuthenticationError) {
        return new AdmissionRefusal("credentials_refused").response();
      }
      if (error instanceof AdmissionRefusal) return error.response();
      if (error instanceof AccessLoginConflict) return error.response();
      if (error instanceof StoredConfigConflict) {
        throw new HttpError(
          409,
          "Account or vault access changed; read current state before retrying.",
        );
      }
      if (error instanceof CredentialInputError) {
        throw new HttpError(
          422,
          "Check the new password or authenticator confirmation.",
        );
      }
      if (
        error instanceof IdentityStateError ||
        error instanceof IdentityRecoveryError ||
        error instanceof IdentityTransactionUnavailable
      ) {
        throw new HttpError(
          503,
          "Account state requires offline operator recovery.",
        );
      }
      throw error;
    }
  };
}

export const HTTP_OPERATIONS = [
  "public",
  "session",
  "manageOwnAccount",
  "createVault",
  "readVault",
  "editNotes",
  "manageVault",
  "shellOrFile",
  "mcp",
] as const;
export type HttpOperation = typeof HTTP_OPERATIONS[number];
export type InstanceAuth = ReturnType<typeof createInstanceAuth>;
export type HttpLease = InstanceAuthorityLease | VaultAuthorityLease;
type VaultReadOperation = "readVault" | "manageVault";
type ReadLeases =
  & { session: InstanceAuthorityLease }
  & {
    [K in VaultReadOperation]: VaultAuthorityLease;
  };

declare module "@pathfinder/pathfinder" {
  interface State {
    identityLease?: HttpLease;
  }
}

/** Select a disclosure at the delivery boundary, not at admission. */
export function discloseAtDelivery<T>(
  lease: Pick<HttpLease, "assertCurrent">,
  value: T,
  withheld: () => T,
): T {
  try {
    lease.assertCurrent();
  } catch {
    return withheld();
  }
  return value;
}

/** JSON whose wire body is decided in the consumer pull, not on construction. */
export function deliveryJsonBody(
  value: () => unknown,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify(value())));
      controller.close();
    },
  }, { highWaterMark: 0 });
}

export function deliveryJson(
  value: () => unknown,
  init?: ResponseInit,
): Response {
  const headers = new Headers(init?.headers);
  headers.set("content-type", "application/json");
  headers.set("cache-control", "no-store");
  headers.delete("content-length");
  return new Response(
    deliveryJsonBody(value),
    { ...init, headers },
  );
}

// Mark only the exact response produced by an outcome owner; no metadata,
// HTTP status or client header can opt a whole route out of disclosure.
const outcomeResponses = new WeakSet<Response>();
export function ownOutcomeResponse(response: Response): Response {
  outcomeResponses.add(response);
  return response;
}

export function ownsOutcomeResponse(response: Response): boolean {
  return outcomeResponses.has(response);
}

// An arbitrary, bounded Worker response cannot replace a status, headers or
// a bodyless response with JSON after the transport has sent the headers.
// Select the complete buffered outcome at the final HTTP handoff instead.
const bufferedOutcomes = new WeakMap<Response, () => Response>();
export function guardedBufferedOutcome(
  lease: HttpLease,
  bytes: Uint8Array<ArrayBuffer> | null,
  init: ResponseInit,
  fallback: () => Response,
): Response {
  // The carrier is never a source for the native response; a consumer of a
  // prepared route outside the native adapter still gets a pull-time fence.
  const guarded = new Response(
    bytes ? lease.disclose(lease.prepare(bytes)) : null,
    init,
  );
  bufferedOutcomes.set(
    guarded,
    () =>
      discloseAtDelivery<Response | null>(lease, null, fallback) ??
        new Response(bytes, init),
  );
  return ownOutcomeResponse(guarded);
}

export function handoffHttpResponse(response: Response): Response {
  const deliver = bufferedOutcomes.get(response);
  if (!deliver) return response;
  bufferedOutcomes.delete(response);
  return deliver();
}

export function committedJson(receipt: unknown, init?: ResponseInit): Response {
  return ownOutcomeResponse(Response.json(receipt, init));
}

export function committedWithPrivateJson<T, R>(
  lease: HttpLease | undefined,
  value: T,
  receipt: R,
  init?: ResponseInit,
): Response {
  if (!lease) return Response.json(value, init);
  return outcomeWithPrivateJson(lease, value, receipt, init);
}

/** The safe outcome belongs to the originating response, not its live data. */
export function outcomeWithPrivateJson<T, R>(
  lease: HttpLease,
  value: T,
  fallback: R,
  init?: ResponseInit,
): Response {
  return ownOutcomeResponse(
    deliveryJson(
      () => discloseAtDelivery<T | R>(lease, value, () => fallback),
      init,
    ),
  );
}

/** Instance operations never consult the selected vault. */
export function singleIdentityVault(vault: AuthorityVault) {
  return (request: Request): AuthorityVault => {
    const targets = new URL(request.url).searchParams.getAll("vault");
    if (
      targets.length > 1 || targets.length === 1 && targets[0] !== "globnotes"
    ) {
      throw new HttpError(400, "Unsupported vault target.");
    }
    return vault;
  };
}

/** Status/headers and each actual body delivery share the admitted lease. */
export function protectVaultResponse(
  lease: HttpLease,
  response: Response,
  noStore = false,
): Response {
  const body = response.body;
  const init = {
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
  };
  if (noStore) init.headers.set("cache-control", "no-store");
  lease.assertCurrent();
  return new Response(body ? lease.stream(body) : null, init);
}

/** Pathfinder forbids touching the original body during its post phase. P02
 * retains it until the refusal is consumed/cancelled. Cancellation is started,
 * not awaited: an uncooperative private source must not hold the refusal open. */
function privateSourceCustody(original: Response) {
  const scope = createOwnershipScope();
  const source = original.body;
  scope.defer(() => {
    if (source) {
      source.cancel().catch((error) =>
        logger.warning("Private response cleanup failed:", error)
      );
    }
  });
  return scope;
}
/** Direct adapters may release a refused source immediately; post-functions use
 * replacePrivateResponse instead so Pathfinder sees an untouched original. */
export async function protectPrivateResponse(
  lease: HttpLease,
  response: Response,
): Promise<Response> {
  try {
    return protectVaultResponse(lease, response);
  } catch (error) {
    const released = await privateSourceCustody(response).releaseAll();
    released.throwIfFailed(error);
    throw error;
  }
}
export async function replacePrivateResponse(
  original: Response,
  refusal: Response,
): Promise<Response> {
  const scope = privateSourceCustody(original);
  const payload = new Uint8Array(await refusal.arrayBuffer());
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        const released = await scope.releaseAll();
        released.throwIfFailed();
        controller.enqueue(payload);
        controller.close();
      },
      async cancel() {
        const released = await scope.releaseAll();
        released.throwIfFailed();
      },
    }, { highWaterMark: 0 }),
    {
      status: refusal.status,
      statusText: refusal.statusText,
      headers: refusal.headers,
    },
  );
}

/** Discovered metadata, not a path or HTTP-method switchboard. Mixed surfaces
 * bind their own operation-qualified lease in catch-all/MCP consumers. */
export function createHttpPolicy(auth: InstanceAuth) {
  const readLease: {
    [K in keyof ReadLeases]: (request: Request) => Promise<ReadLeases[K]>;
  } = {
    session: (request) => auth.instanceLease(request, "readInstance"),
    readVault: (request) => auth.lease(request, "readVault"),
    manageVault: (request) => auth.lease(request, "manageVault"),
  };
  return Object.freeze({
    async admit(
      request: Request,
      operation: unknown,
    ): Promise<HttpLease | null> {
      if (
        typeof operation !== "string" ||
        !HTTP_OPERATIONS.includes(operation as HttpOperation)
      ) {
        throw new HttpError(403, "Endpoint access requirement is missing.");
      }
      if (
        operation === "public" || operation === "shellOrFile" ||
        operation === "mcp"
      ) return null;
      if (operation === "session") {
        return await auth.instanceLease(request, "readInstance");
      }
      if (operation === "manageOwnAccount" || operation === "createVault") {
        return await auth.instanceLease(request, operation);
      }
      return await auth.lease(
        request,
        operation as "readVault" | "editNotes" | "manageVault",
      );
    },
    async read(
      request: Request,
      operation: VaultReadOperation,
      prepare: (lease: VaultAuthorityLease) => Promise<Response>,
    ): Promise<Response> {
      const lease = await auth.lease(request, operation);
      lease.assertCurrent();
      return protectPrivateResponse(lease, await prepare(lease));
    },
    async json<T, K extends keyof ReadLeases>(
      request: Request,
      operation: K,
      prepare: (lease: ReadLeases[K]) => Promise<T>,
    ): Promise<Response> {
      const lease = await readLease[operation](request);
      const handle = await lease.read(() => prepare(lease));
      return new Response(lease.body(handle), {
        headers: { "content-type": "application/json" },
      });
    },
  });
}
