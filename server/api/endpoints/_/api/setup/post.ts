// SPDX-License-Identifier: LGPL-3.0-only
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { bootstrapHandlers } from "@server/auth/bootstrap.ts";
import { identityHttp } from "@server/auth/http_policy.ts";
import { routeInstance } from "@server/vaults/route_adapters.ts";

export const operation = "public";
export default identityHttp(
  async (request: PathfinderRequest, context?: Context) => {
    const response = await bootstrapHandlers(routeInstance(context).bootstrap)
      .post(
        request._raw,
      );
    response.headers.set("cache-control", "no-store");
    return response;
  },
);
