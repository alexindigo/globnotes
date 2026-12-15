// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "manageVault";
import type { PathfinderRequest } from "@pathfinder/pathfinder";
import { PluginContractError } from "@server/plugins/contracts.ts";
import type { Context } from "@pathfinder/pathfinder";
import { routeAuth, routeServices } from "@server/vaults/route_adapters.ts";
import { deliverAdmissionRefusals } from "@server/auth/admission_refusal.ts";
import { readPermissionBody } from "../../../permissions/put.ts";

export default deliverAdmissionRefusals(
  async (request: PathfinderRequest, context?: Context) => {
    const { pluginNetwork } = routeServices(context);
    const guard = await routeAuth(context).settingsWriteGuard(request._raw);
    try {
      return await pluginNetwork!.controls(
        String(request.params.id),
        await readPermissionBody(request),
        String(request.params.request),
        guard,
      );
    } catch (error) {
      if (error instanceof PluginContractError) {
        return Response.json({ detail: error.message, code: error.code }, {
          status: error.status,
        });
      }
      throw error;
    }
  },
);
