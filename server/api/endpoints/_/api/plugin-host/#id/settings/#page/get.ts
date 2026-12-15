// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";
import type { PathfinderRequest } from "@pathfinder/pathfinder";

import { deliverAdmissionRefusals } from "@server/auth/admission_refusal.ts";
import { PluginContractError } from "@server/plugins/contracts.ts";
import type { Context } from "@pathfinder/pathfinder";
import {
  routeAuth,
  routeComposition,
  routeServices,
} from "@server/vaults/route_adapters.ts";

/** Runtime values for enabled browser contributions; full page for Admin. */
export default deliverAdmissionRefusals(
  async (request: PathfinderRequest, context?: Context) => {
    try {
      return await routeComposition(context).responses.pluginSettings(
        request._raw,
        routeServices(context).pluginData!,
        String(request.params.id),
        String(request.params.page),
        routeAuth(context),
      );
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
