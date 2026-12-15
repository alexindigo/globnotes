// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";

import {
  type Context,
  HttpError,
  type PathfinderRequest,
} from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";
import { pluginAssetFingerprint } from "@server/vaults/routes.ts";

/** GET /_/plugins/<id>/client.js — serves a plugin's editor-half client
 * module fresh from disk (mirrors plugins.css/get.ts: an edit shows
 * without a restart). The browser resolves the module's bare imports via
 * the app's import map. Auth flows through the app-wide middleware. */
export default function (
  request: PathfinderRequest<{ id: string }>,
  context?: Context,
) {
  const plugins = routeServices(context).plugins;
  const fingerprint = pluginAssetFingerprint(request, context);
  const mod =
    (fingerprint === undefined
      ? plugins?.getClientModule(request.params.id)
      : plugins?.getModule(request.params.id, "editor", fingerprint)) ?? null;
  if (mod === null) {
    throw new HttpError(404, "plugin client module not found");
  }
  return new Response(mod, {
    headers: { "content-type": "text/javascript; charset=utf-8" },
  });
}
