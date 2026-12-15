// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";
import { HttpError } from "@pathfinder/pathfinder";
import { listConflicts } from "@server/hub/conflicts.ts";
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";

export default function (_request?: PathfinderRequest, context?: Context) {
  const { hub, config } = routeServices(context);
  if (!hub) throw new HttpError(503, "Conflicts unavailable");
  return Response.json(
    listConflicts({
      hub,
      stateRoot: Deno.realPathSync(config.statePath),
    }),
    { headers: { "cache-control": "no-store" } },
  );
}
