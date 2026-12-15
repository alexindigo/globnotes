// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";

import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { HttpError } from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";
import { pluginAssetFingerprint } from "@server/vaults/routes.ts";

/** GET /_/plugins/<id>/app.js — a plugin's browser application-runtime
 * module (manifest runtime.client), served fresh from disk like client.js.
 * Enablement is vault policy: getModule only resolves enabled plugins.
 * Prepared routing requires the enabled source's fingerprint in `?v=`.
 * Single-vault routing treats the query as a cache-buster. */
export default function (request: PathfinderRequest, context?: Context) {
  const mod = routeServices(context).plugins?.getModule(
    String(request.params.id),
    "application",
    pluginAssetFingerprint(request, context),
  ) ??
    null;
  if (mod === null) {
    throw new HttpError(404, "plugin application module not found");
  }
  return new Response(mod, {
    headers: { "content-type": "text/javascript; charset=utf-8" },
  });
}
