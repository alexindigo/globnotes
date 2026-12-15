// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "mcp";

/** DELETE /_/mcp — stateless MCP has no sessions or server-initiated streams:
 * 405 with `Allow: POST` (server/mcp/endpoint.ts). */

import {
  type Context,
  HttpError,
  type PathfinderRequest,
} from "@pathfinder/pathfinder";
import { state } from "@server/state.ts";
import { preparedMcp, preparedRoutes } from "@server/vaults/routes.ts";

export default function (
  request: PathfinderRequest,
  context?: Context,
): Response {
  const mcp = context && preparedRoutes(context)
    ? preparedMcp(context)
    : state.mcp;
  if (!mcp) throw new HttpError(404, "Not Found");
  return mcp.notAllowed(request._raw);
}
