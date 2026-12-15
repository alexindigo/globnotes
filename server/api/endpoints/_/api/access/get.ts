// SPDX-License-Identifier: LGPL-3.0-only
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { vaultAccessHandlers } from "@server/auth/access.ts";
import { identityHttp } from "@server/auth/http_policy.ts";
import { routeAccess, routeAuth } from "@server/vaults/route_adapters.ts";
export const operation = "manageVault";
export default identityHttp((request: PathfinderRequest, context?: Context) => {
  return vaultAccessHandlers(
    routeAccess(context),
    routeAuth(context).principal,
  ).get(request._raw);
});
