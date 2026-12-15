// SPDX-License-Identifier: LGPL-3.0-only
// A command can perform effects without returning a mutation receipt. Only
// dedicated read surfaces, not arbitrary Worker callbacks, admit View.
export const operation = "editNotes";
import { HttpError, type PathfinderRequest } from "@pathfinder/pathfinder";
import type { Context } from "@pathfinder/pathfinder";
import { routeAuth, routeServices } from "@server/vaults/route_adapters.ts";
import { type createInstanceAuth } from "@server/auth/middleware.ts";
import type { PluginRuntime } from "@server/plugins/runtime.ts";
import { deliverAdmissionRefusals } from "@server/auth/admission_refusal.ts";
import { outcomeWithPrivateJson } from "@server/auth/http_policy.ts";
import {
  OperationError,
  PluginCommandNotFound,
} from "@server/plugins/errors.ts";
import { readRequestJson } from "@server/auth/request_json.ts";
import { dispatchPluginHttp } from "@server/plugins/http_dispatch.ts";

export function createIdentityPluginCommand(
  auth: ReturnType<typeof createInstanceAuth>,
  runtime: PluginRuntime,
) {
  return deliverAdmissionRefusals(async (request: PathfinderRequest) => {
    const lease = await auth.lease(request._raw, operation);
    lease.assertCurrent();
    const id = String(request.params.id);
    if (!runtime.isEnabled(id)) throw new HttpError(404, "Not Found");
    const payload = await readRequestJson(request.body, { allowEmpty: true });
    lease.assertCurrent();
    return await dispatchPluginHttp(
      lease,
      (dispatch) =>
        runtime.invokeCommand(
          id,
          String(request.params.command),
          payload,
          lease.viewer,
          dispatch,
        ),
      (result, unknown) => {
        const projection = { result };
        const prepared = lease.prepare(projection);
        return unknown
          ? outcomeWithPrivateJson(lease, projection, unknown)
          : new Response(lease.body(prepared), {
            headers: { "content-type": "application/json" },
          });
      },
      (error) => {
        if (error instanceof HttpError || error instanceof OperationError) {
          throw error;
        }
        if (error instanceof PluginCommandNotFound) {
          throw new HttpError(404, "Not Found");
        }
        throw new HttpError(500, "plugin command failed");
      },
    );
  });
}

/** POST /_/api/plugin-host/<id>/commands/<command> — invoke a registered
 * server command; the result is the command's actual return value. */
export default function (request: PathfinderRequest, context?: Context) {
  const runtime = routeServices(context).plugins?.runtime;
  if (!runtime) throw new HttpError(404, "Not Found");
  return createIdentityPluginCommand(routeAuth(context), runtime)(request);
}
