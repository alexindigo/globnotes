// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";

import { headPluginEndpoint } from "@server/plugins/proxy.ts";

export default async function (request: PathfinderRequest, context?: Context) {
  return await headPluginEndpoint(request, undefined, routeServices(context));
}
