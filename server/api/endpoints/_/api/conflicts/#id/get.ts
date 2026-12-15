// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";
import { HttpError, type PathfinderRequest } from "@pathfinder/pathfinder";
import { readConflict } from "@server/hub/conflicts.ts";
import type { Context } from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";

export default function (
  request: PathfinderRequest<{ id: string }>,
  context?: Context,
) {
  const { hub, config } = routeServices(context);
  if (!hub) throw new HttpError(503, "Conflicts unavailable");
  return Response.json(
    readConflict({
      hub,
      stateRoot: Deno.realPathSync(config.statePath),
    }, request.params.id),
    { headers: { "cache-control": "no-store" } },
  );
}
