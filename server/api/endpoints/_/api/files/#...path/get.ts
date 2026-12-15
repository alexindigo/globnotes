// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";
import { createIdentityFileGet } from "@server/files/response.ts";
export { createIdentityFileGet };
import { deliverAdmissionRefusals } from "@server/auth/admission_refusal.ts";
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { routeAuth, routeServices } from "@server/vaults/route_adapters.ts";

/** Download a file from anywhere in the notes tree (direct API access —
 * raw markdown for agents; note-relative vault files are served by the
 * root catch-all). */
export default deliverAdmissionRefusals(function (
  request: PathfinderRequest<{ path: string }>,
  context?: Context,
): Promise<Response> {
  return createIdentityFileGet(
    routeAuth(context),
    routeServices(context).files,
  )(
    request._raw,
    request.params.path,
  );
});
