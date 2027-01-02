// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "manageVault";
import type { PathfinderRequest } from "@pathfinder/pathfinder";

import { HttpError } from "@pathfinder/pathfinder";
import { PluginContractError } from "@server/plugins/contracts.ts";
import type { Context } from "@pathfinder/pathfinder";
import { routeAuth, routeServices } from "@server/vaults/route_adapters.ts";
import { deliverAdmissionRefusals } from "@server/auth/admission_refusal.ts";
import { readRequestObject } from "@server/auth/request_json.ts";

/** PUT /_/api/plugin-host/policy - one of the vault's two plugin switches.
 * `autoEnable` turns new plugins on; existing inventory choices are
 * materialized into the explicit lists first. `autoUpdate` takes stored
 * updates without a review. A pinned one rejects with 409 policy_pinned. */
export default deliverAdmissionRefusals(
  async (request: PathfinderRequest, context?: Context) => {
    const { plugins } = routeServices(context);
    const guard = await routeAuth(context).settingsWriteGuard(request._raw);
    const body = (await readRequestObject(request.body)) as {
      autoEnable?: boolean;
      autoUpdate?: boolean;
      revision?: number;
      signature?: string;
    };
    const { autoEnable, autoUpdate } = body;
    if ((autoEnable === undefined) === (autoUpdate === undefined)) {
      throw new HttpError(422, "send exactly one of autoEnable and autoUpdate");
    }
    const expected = {
      revision: body.revision ?? -1,
      signature: body.signature ?? "",
    };
    try {
      const { policy } = plugins!;
      const result = autoUpdate === undefined
        ? await policy.setAutoEnable(autoEnable!, expected, guard)
        : await policy.setAutoUpdate(autoUpdate, expected, guard);
      // reconcile()'s change notification publishes the invalidation.
      await plugins!.reconcileOwners();
      return { policy: result.metadata };
    } catch (e) {
      if (e instanceof PluginContractError) {
        return Response.json(
          { detail: e.message, code: e.code },
          { status: e.status },
        );
      }
      throw e;
    }
  },
);
