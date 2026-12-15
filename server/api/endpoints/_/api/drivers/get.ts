// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "manageVault";
import { HttpError } from "@pathfinder/pathfinder";
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";
export default async function (
  _request?: PathfinderRequest,
  context?: Context,
) {
  const { drivers } = routeServices(context);
  if (!drivers) throw new HttpError(503, "Sync is unavailable");
  return Response.json(await drivers.view(), {
    headers: { "cache-control": "no-store" },
  });
}
