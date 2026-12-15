// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";

/** GET /_/api/tags — all indexed tags. Authenticated like the Python route. */

import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";

export default function (
  _request?: PathfinderRequest,
  context?: Context,
): string[] {
  return routeServices(context).indexer?.getTags() ?? [];
}
