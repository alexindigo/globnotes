// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "manageVault";
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import {
  reviewRequest,
  sourceControl,
} from "@server/plugins/source_control.ts";
/** POST /_/api/plugin-sources/review - what a version may do here. */
export default function (request: PathfinderRequest, context?: Context) {
  return sourceControl(
    request,
    context,
    async (sources, body, { signal }) => {
      const version = reviewRequest(body);
      return Response.json(
        "fingerprint" in version
          ? await sources.reviewStored(version)
          : await sources.reviewDownload(version, signal),
      );
    },
  );
}
