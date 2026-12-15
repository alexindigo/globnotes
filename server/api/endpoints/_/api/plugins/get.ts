// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "manageVault";

import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";

/** GET /_/api/plugins — manifest listing for the settings UI (no worker
 * spawn; enable/disable state lives client-side in localStorage). */
export default function (_request?: PathfinderRequest, context?: Context) {
  return routeServices(context).plugins?.listPlugins() ?? [];
}
