// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "manageVault";
import type { PathfinderRequest } from "@pathfinder/pathfinder";

import { HttpError } from "@pathfinder/pathfinder";
import { PluginContractError } from "@server/plugins/contracts.ts";
import type { Context } from "@pathfinder/pathfinder";
import { routeAuth, routeServices } from "@server/vaults/route_adapters.ts";
import { deliverAdmissionRefusals } from "@server/auth/admission_refusal.ts";
import { readRequestObject } from "@server/auth/request_json.ts";

/** PUT /_/api/plugin-host/<id>/enabled — revision/signature-checked vault
 * enablement with immediate runtime reconciliation. */
export default deliverAdmissionRefusals(
  async (request: PathfinderRequest, context?: Context) => {
    const { plugins } = routeServices(context);
    const guard = await routeAuth(context).settingsWriteGuard(request._raw);
    const body = (await readRequestObject(request.body)) as {
      enabled?: boolean;
      revision?: number;
      signature?: string;
    };
    if (typeof body.enabled !== "boolean") {
      throw new HttpError(422, "enabled must be a boolean");
    }
    try {
      const result = await plugins!.policy.setEnabled(
        String(request.params.id),
        body.enabled,
        { revision: body.revision ?? -1, signature: body.signature ?? "" },
        guard,
      );
      // reconcile()'s change notification publishes the invalidation.
      await plugins!.reconcileOwners({
        replaceId: body.enabled ? String(request.params.id) : undefined,
      });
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
