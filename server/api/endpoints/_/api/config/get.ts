// SPDX-License-Identifier: LGPL-3.0-only
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { identityHttp } from "@server/auth/http_policy.ts";
import { assertVaultTarget } from "@server/config/projection.ts";
import { state } from "@server/state.ts";
import { preparedRoutes } from "@server/vaults/routes.ts";
export const operation = "session";
export const vaultTarget = "optional";
export default identityHttp((request: PathfinderRequest, context?: Context) => {
  const routes = preparedRoutes(context);
  if (routes) {
    const bound = context?.state.vaultRequest;
    return bound
      ? bound.bundle.identity.responses.config(request._raw, bound.auth)
      : routes.status(request._raw);
  }
  assertVaultTarget(state.config, request);
  return state.identity!.composition.responses.config(request._raw);
});
