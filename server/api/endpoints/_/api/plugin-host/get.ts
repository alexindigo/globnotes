// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";

import type { PathfinderRequest } from "@pathfinder/pathfinder";
import type { Context } from "@pathfinder/pathfinder";
import { routeAuth, routeComposition } from "@server/vaults/route_adapters.ts";

/** GET /_/api/plugin-host — authoritative catalog: revision, runtime
 * status, capabilities, commands, pages and framework blocking annotations.
 * Private plugin data is never included. */
export default (request: PathfinderRequest, context?: Context) =>
  routeComposition(context).responses.catalog(request._raw, routeAuth(context));
