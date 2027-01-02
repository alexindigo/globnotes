// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "manageVault";
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { committedJson } from "@server/auth/http_policy.ts";
import {
  installRequest,
  sourceControl,
} from "@server/plugins/source_control.ts";
/** POST /_/api/plugin-sources/install - stores a version; an update is then
 * accepted in this vault. */
export default function (request: PathfinderRequest, context?: Context) {
  return sourceControl(
    request,
    context,
    async (sources, body, { lease, signal }) =>
      committedJson(
        await sources.install(lease, installRequest(body), signal),
        { headers: { "cache-control": "no-store" } },
      ),
  );
}
