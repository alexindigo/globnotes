// SPDX-License-Identifier: LGPL-3.0-only
import type { PathfinderRequest } from "@pathfinder/pathfinder";
import { activeAuth } from "@server/auth/middleware.ts";
import { deliverAdmissionRefusals } from "@server/auth/admission_refusal.ts";
import { createIdentityCatchAll, vaultCatchAll } from "@server/catchall.ts";
import type { Context } from "@pathfinder/pathfinder";
import { preparedRoutes } from "@server/vaults/routes.ts";
import { state } from "@server/state.ts";
export { createIdentityCatchAll } from "@server/catchall.ts";
export const operation = "shellOrFile";
export default deliverAdmissionRefusals(
  (request: PathfinderRequest, context?: Context) => {
    const prepared = preparedRoutes(context);
    return prepared
      ? vaultCatchAll(request, prepared)
      : createIdentityCatchAll(activeAuth(), state.files)(request);
  },
);
