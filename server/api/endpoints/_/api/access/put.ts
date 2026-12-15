// SPDX-License-Identifier: LGPL-3.0-only
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { vaultAccessHandlers } from "@server/auth/access.ts";
import { identityHttp, ownOutcomeResponse } from "@server/auth/http_policy.ts";
import { routeAccess, routeAuth } from "@server/vaults/route_adapters.ts";
export const operation = "manageVault";
export default identityHttp(
  async (request: PathfinderRequest, context?: Context) => {
    const response = await vaultAccessHandlers(
      routeAccess(context),
      routeAuth(context).principal,
    ).put(request._raw);
    return response.ok ? ownOutcomeResponse(response) : response;
  },
);
