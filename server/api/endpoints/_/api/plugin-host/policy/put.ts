// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "manageVault";
import type { PathfinderRequest } from "@pathfinder/pathfinder";

import { HttpError } from "@pathfinder/pathfinder";
import { PluginContractError } from "@server/plugins/contracts.ts";
import type { Context } from "@pathfinder/pathfinder";
import { routeAuth, routeServices } from "@server/vaults/route_adapters.ts";
import { deliverAdmissionRefusals } from "@server/auth/admission_refusal.ts";
import { readRequestObject } from "@server/auth/request_json.ts";

/** PUT /_/api/plugin-host/policy — vault auto-enable default. Existing
 * inventory choices are materialized into the explicit lists first; a
 * pinned env default rejects with 409 policy_pinned. */
export default deliverAdmissionRefusals(
  async (request: PathfinderRequest, context?: Context) => {
    const { plugins } = routeServices(context);
    const guard = await routeAuth(context).settingsWriteGuard(request._raw);
    const body = (await readRequestObject(request.body)) as {
      autoEnable?: boolean;
      revision?: number;
      signature?: string;
    };
    if (typeof body.autoEnable !== "boolean") {
      throw new HttpError(422, "autoEnable must be a boolean");
    }
    const catalog = await plugins!.catalog();
    try {
      const result = await plugins!.policy.setAutoEnable(
        body.autoEnable,
        catalog.plugins.map((p) => p.id),
        { revision: body.revision ?? -1, signature: body.signature ?? "" },
        guard,
      );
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
