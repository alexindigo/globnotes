// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";

/** GET /_/api/index-status - vault reader sync progress. */

import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";

export default function (_request?: PathfinderRequest, context?: Context): {
  syncing: boolean;
  initial: boolean;
  done: number;
  total: number;
  failed?: number;
} {
  return routeServices(context).indexer?.indexStatus ??
    { syncing: false, initial: true, done: 0, total: 0, failed: 0 };
}
