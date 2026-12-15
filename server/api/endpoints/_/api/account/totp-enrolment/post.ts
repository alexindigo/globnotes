// SPDX-License-Identifier: LGPL-3.0-only
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { ownAccountHandlers } from "@server/auth/account.ts";
import { identityHttp } from "@server/auth/http_policy.ts";
import {
  instanceRouteAuth,
  routeInstance,
} from "@server/vaults/route_adapters.ts";
export const operation = "manageOwnAccount";
export default identityHttp((request: PathfinderRequest, context?: Context) => {
  const identity = routeInstance(context);
  return ownAccountHandlers(
    identity.account,
    instanceRouteAuth(context).principal,
  ).enrolment(request._raw);
});
