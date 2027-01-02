// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "manageVault";
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import {
  browseRequest,
  sourceControl,
} from "@server/plugins/source_control.ts";
/** POST /_/api/plugin-sources/browse - what a source offers this vault. */
export default function (request: PathfinderRequest, context?: Context) {
  return sourceControl(
    request,
    context,
    async (sources, body, { signal }) =>
      Response.json(await sources.browse(browseRequest(body).source, signal)),
  );
}
