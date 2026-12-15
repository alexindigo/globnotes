// SPDX-License-Identifier: LGPL-3.0-only
import {
  type Context,
  HttpError,
  type PathfinderRequest,
} from "@pathfinder/pathfinder";
import { createIdentityVaultChanges } from "@server/hub/identity_changes.ts";
import {
  routeAuth,
  routeComposition,
  routeServices,
} from "@server/vaults/route_adapters.ts";
import { deliverAdmissionRefusals } from "@server/auth/admission_refusal.ts";
export const operation = "readVault";
export default deliverAdmissionRefusals(
  (request: PathfinderRequest, context?: Context) => {
    const { hub, drivers, config } = routeServices(context);
    const identity = routeComposition(context);
    const auth = routeAuth(context);
    if (!hub) throw new HttpError(503, "Vault changes are unavailable.");
    return createIdentityVaultChanges(
      (raw) => identity.streamAccess(raw, auth),
      {
        vaultId: identity.vault.id,
        hub,
        root: config.notesPath,
        stateRoot: config.statePath,
        drivers: () => drivers,
      },
    )(request);
  },
);
