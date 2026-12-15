// SPDX-License-Identifier: LGPL-3.0-only
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { identityHttp } from "@server/auth/http_policy.ts";
import { identityTokenHandler } from "@server/auth/token_handler.ts";
import { routeInstance } from "@server/vaults/route_adapters.ts";
export const operation = "public";
export default identityHttp((request: PathfinderRequest, context?: Context) => {
  const identity = routeInstance(context);
  return identityTokenHandler(identity.sessions)(request._raw);
});
