// SPDX-License-Identifier: LGPL-3.0-only
/** JSON control requests: one bounded body, and the replies for failures the
 * caller can act on. */
import { HttpError } from "@pathfinder/pathfinder";
import { AdmissionRefusal } from "./auth/admission_refusal.ts";
import { type ObservedClock, processClock } from "./observed_time.ts";
import { OperationError, toOperationResponse } from "./plugins/errors.ts";
import { pluginFailure } from "./plugins/failures.ts";

const BODY_BYTES = 1024 * 1024;
const BODY_SECONDS = 30;

/** Another website can make a browser send a form or plain text with the
 * visitor's cookie, but not this type. Parameters are allowed. */
export function assertJsonRequest(request: Request, what: string): void {
  const [type] = (request.headers.get("content-type") ?? "").split(";");
  if (type.trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, `${what} must be application/json`);
  }
}

/** Reads the whole body as JSON. `what` names it in a refusal. */
export async function readControlJson(
  request: Request,
  what: string,
  clock: ObservedClock = processClock,
): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, `${what} require JSON`);
  const expired = Promise.withResolvers<never>();
  const cancel = clock.deadline(BODY_SECONDS * 1000, () => {
    expired.reject(new HttpError(408, `${what} timed out`));
    reader.cancel().catch(() => undefined);
  });
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await Promise.race([
        reader.read(),
        expired.promise,
      ]);
      if (done) break;
      size += value.length;
      if (size > BODY_BYTES) {
        reader.cancel().catch(() => undefined);
        throw new HttpError(413, `${what} exceed 1 MiB`);
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return parse(new TextDecoder().decode(bytes), what);
  } finally {
    cancel();
    reader.releaseLock();
  }
}

function parse(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, `Invalid ${what.toLowerCase()}`);
  }
}

/** A failure with a code that the page can act on. */
export function codedReply(
  status: number,
  body: { readonly code: string; readonly detail: string },
): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

function uncached(response: Response): Response {
  response.headers.set("cache-control", "no-store");
  return response;
}

/** The reply for a known failure. Any other one is thrown again. */
export function controlFailure(error: unknown): Response {
  if (error instanceof AdmissionRefusal) return uncached(error.response());
  if (error instanceof OperationError) {
    return uncached(toOperationResponse(error));
  }
  const failure = pluginFailure(error);
  if (failure) return codedReply(failure.status, failure.body);
  if (error instanceof HttpError) {
    error.headers = { ...error.headers, "Cache-Control": "no-store" };
  }
  throw error;
}
