// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "manageVault";
import { PluginContractError } from "@server/plugins/contracts.ts";
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";

export default async function (
  _request?: PathfinderRequest,
  context?: Context,
) {
  try {
    return await routeServices(context).pluginNetwork!.pending();
  } catch (error) {
    if (error instanceof PluginContractError) {
      return Response.json({ detail: error.message, code: error.code }, {
        status: error.status,
      });
    }
    throw error;
  }
}
