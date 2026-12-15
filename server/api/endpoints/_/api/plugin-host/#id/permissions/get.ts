// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "manageVault";
import type { PathfinderRequest } from "@pathfinder/pathfinder";
import { PluginContractError } from "@server/plugins/contracts.ts";
import type { Context } from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";

/** Worker-free metadata, including disabled/failed/settings-less plugins. */
export default async function (request: PathfinderRequest, context?: Context) {
  try {
    return await routeServices(context).pluginNetwork!.view(
      String(request.params.id),
    );
  } catch (error) {
    if (error instanceof PluginContractError) {
      return Response.json({ detail: error.message, code: error.code }, {
        status: error.status,
      });
    }
    throw error;
  }
}
