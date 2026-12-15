// SPDX-License-Identifier: LGPL-3.0-only
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { identityAuthCheck } from "@server/auth/access.ts";
import { identityHttp } from "@server/auth/http_policy.ts";
import { state } from "@server/state.ts";
import { preparedRoutes } from "@server/vaults/routes.ts";
export const operation = "session";
export const vaultTarget = "accessReceipt";
export default identityHttp((request: PathfinderRequest, context?: Context) => {
  const routes = preparedRoutes(context);
  if (routes) {
    const bound = context?.state.vaultRequest;
    if (!bound) return routes.status(request._raw);
    return identityAuthCheck(
      request._raw,
      bound.access,
      bound.auth.principal,
      (raw) => bound.bundle.identity.responses.status(raw, bound.auth),
      bound,
    );
  }
  const { access, composition } = state.identity!;
  return identityAuthCheck(
    request._raw,
    access,
    composition.auth.principal,
    composition.responses.status,
  );
});
