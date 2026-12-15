// SPDX-License-Identifier: LGPL-3.0-only
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { createIdentityPluginEvents } from "@server/plugins/identity_events.ts";
import { routeAuth, routeComposition } from "@server/vaults/route_adapters.ts";
import { deliverAdmissionRefusals } from "@server/auth/admission_refusal.ts";
export const operation = "readVault";
export default deliverAdmissionRefusals(
  (request: PathfinderRequest, context?: Context) => {
    const identity = routeComposition(context);
    const auth = routeAuth(context);
    return createIdentityPluginEvents((raw) =>
      identity.streamAccess(raw, auth)
    )(request);
  },
);
