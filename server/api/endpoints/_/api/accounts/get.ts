// SPDX-License-Identifier: LGPL-3.0-only
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { identityHttp } from "@server/auth/http_policy.ts";
import { routeAuth, routeProvisioning } from "@server/vaults/route_adapters.ts";
export const operation = "session";
export const vaultTarget = "provisioningReceipt";
export default identityHttp(
  async (request: PathfinderRequest, context?: Context) => {
    const raw = request._raw;
    const bound = context?.state.vaultRequest;
    const ids = request.query.getAll("operationId");
    return routeProvisioning(context).reviewResponse(
      await routeAuth(context).principal(raw),
      bound && ids.length !== 1 ? undefined : ids[0],
      raw.signal,
      bound?.requireExactReceipt,
    );
  },
);
