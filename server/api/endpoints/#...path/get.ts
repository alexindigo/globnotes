// SPDX-License-Identifier: LGPL-3.0-only
import type { PathfinderRequest } from "@pathfinder/pathfinder";
import { deliverAdmissionRefusals } from "@server/auth/admission_refusal.ts";
import { vaultCatchAll } from "@server/catchall.ts";
import type { Context } from "@pathfinder/pathfinder";
import { requireVaultRoutes } from "@server/vaults/routes.ts";
export { createIdentityCatchAll } from "@server/catchall.ts";
export const operation = "shellOrFile";
export default deliverAdmissionRefusals(
  (request: PathfinderRequest, context: Context) =>
    vaultCatchAll(request, requireVaultRoutes(context)),
);
