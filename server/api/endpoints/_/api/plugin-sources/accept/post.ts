// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "manageVault";
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { committedJson } from "@server/auth/http_policy.ts";
import {
  acceptRequest,
  sourceControl,
} from "@server/plugins/source_control.ts";
/** POST /_/api/plugin-sources/accept - runs a stored version in this vault. */
export default function (request: PathfinderRequest, context?: Context) {
  return sourceControl(request, context, async (sources, body, { lease }) => {
    const { id, fingerprint, revision, signature, allow, shown } =
      acceptRequest(body);
    const { changed, result } = await sources.accept(lease, id, fingerprint, {
      policy: { revision, signature },
      allow,
      shown,
    });
    const headers = { "cache-control": "no-store" };
    return changed
      ? committedJson(result, { headers })
      : Response.json(result, { status: 409, headers });
  });
}
