// SPDX-License-Identifier: LGPL-3.0-only
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { identityHttp, ownOutcomeResponse } from "@server/auth/http_policy.ts";
import { readRequestJson } from "@server/auth/request_json.ts";
import {
  routeAccess,
  routeAuth,
  routeProvisioning,
} from "@server/vaults/route_adapters.ts";
export const operation = "manageVault";
export default identityHttp(
  async (request: PathfinderRequest, context?: Context) => {
    const raw = request._raw;
    const provisioning = routeProvisioning(context);
    const principal = await routeAuth(context).principal(raw);
    const admission = routeAccess(context).admit(principal);
    const input = await readRequestJson(request.body);
    admission.assertCurrent();
    const body = await provisioning.createAndAdd(
      principal,
      input,
      raw.signal,
    );
    return ownOutcomeResponse(
      new Response(body, {
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      }),
    );
  },
);
