// SPDX-License-Identifier: LGPL-3.0-only
import { identityHttp } from "@server/auth/http_policy.ts";
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { routeInstance } from "@server/vaults/route_adapters.ts";
export const operation = "public";
export default identityHttp((_request?: PathfinderRequest, context?: Context) =>
  Response.json(routeInstance(context).bootstrap.status())
);
