// SPDX-License-Identifier: LGPL-3.0-only

/**
 * App-wide account admission uses operation metadata, not the HTTP method.
 *
 * Dir `/_` covers the whole app space but NOT layer0's `/_status` (no
 * prefix overlap — layer0 is the package's own tree).
 */

import { HttpError, type Middleware } from "@pathfinder/pathfinder";
import { OperationError, toOperationResponse } from "@server/plugins/errors.ts";
import {
  createHttpPolicy,
  type HttpLease,
  type HttpOperation,
  type InstanceAuth,
  ownsOutcomeResponse,
  protectVaultResponse,
  replacePrivateResponse,
} from "@server/auth/http_policy.ts";

import { activeAuth } from "@server/auth/middleware.ts";
import {
  AdmissionRefusal,
  isAdmissionRefusalResponse,
} from "@server/auth/admission_refusal.ts";
import { logger } from "@server/logger.ts";
import { preparedRoutes } from "@server/vaults/routes.ts";

declare module "@pathfinder/pathfinder" {
  interface Meta {
    operation?: HttpOperation;
    vaultTarget?:
      | "brand"
      | "optional"
      | "accessReceipt"
      | "provisioningReceipt";
  }
}

export function createIdentityAuthMiddleware(
  auth: InstanceAuth,
  operation?: HttpOperation,
): Middleware {
  const policy = createHttpPolicy(auth);
  return async (request, context) => {
    if (context.miss !== undefined) return;
    let lease: HttpLease | null;
    try {
      lease = await policy.admit(
        request._raw,
        operation ?? context.meta.operation,
      );
    } catch (error) {
      if (error instanceof AdmissionRefusal) return error.response();
      throw error;
    }
    if (!lease) return;
    context.state.identityLease = lease;
    return (response) => {
      if (
        ownsOutcomeResponse(response._raw) ||
        isAdmissionRefusalResponse(response._raw)
      ) return;
      try {
        return protectVaultResponse(
          lease,
          response._raw,
          !!context.state.vaultRequest,
        );
      } catch (error) {
        if (error instanceof OperationError) {
          return replacePrivateResponse(
            response._raw,
            toOperationResponse(error),
          );
        }
        if (error instanceof AdmissionRefusal) {
          return replacePrivateResponse(response._raw, error.response());
        }
        if (error instanceof HttpError) {
          return replacePrivateResponse(
            response._raw,
            Response.json({ detail: error.detail }, {
              status: error.status,
              headers: error.headers,
            }),
          );
        }
        // Preserve Pathfinder's generic 500 outcome while retaining source
        // custody until consumption, including abort/lifetime/unknown failures.
        logger.error("Private response refused:", error);
        return replacePrivateResponse(
          response._raw,
          new Response(null, { status: 500 }),
        );
      }
    };
  };
}

export default (async (request, context) => {
  if (context.miss !== undefined) return; // 404/405 stay public
  const routes = preparedRoutes(context);
  if (!routes) {
    return await createIdentityAuthMiddleware(activeAuth())(request, context);
  }
  const operation = context.meta.operation;
  const kind = context.meta.vaultTarget;
  let selected = routes.auth;
  let override: HttpOperation | undefined;
  try {
    const isReceipt = kind === "provisioningReceipt" ||
      kind === "accessReceipt" && request.query.has("accessUpdateId");
    const required = operation === "readVault" || operation === "editNotes" ||
      operation === "manageVault" || kind === "brand" || isReceipt;
    if (required || kind === "optional" || kind === "accessReceipt") {
      const name = routes.targetName(request._raw, required);
      if (name) {
        const bound = await routes.bind(request._raw, name, {
          receipt: isReceipt,
        });
        context.state.vaultRequest = bound;
        selected = bound.auth;
        if (kind === "brand") override = "readVault";
      }
    }
  } catch (error) {
    if (error instanceof AdmissionRefusal) return error.response();
    throw error;
  }
  return await createIdentityAuthMiddleware(selected, override)(
    request,
    context,
  );
}) satisfies Middleware;
