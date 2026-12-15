// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "mcp";

/** POST /_/mcp — the MCP endpoint (server/mcp/endpoint.ts, docs/mcp.md).
 * It authenticates like the REST API itself: every MCP call is a POST, so
 * the method-based read-only gate of the auth middleware does not apply. */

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
): Promise<Response> {
  const mcp = context && preparedRoutes(context)
    ? preparedMcp(context)
    : state.mcp;
  if (!mcp) throw new HttpError(404, "Not Found");
  // The peer address as the HTTP server saw it: the rate limit's client
  // key without authentication.
  return mcp.post(request._raw, {
    remoteAddress: request.remoteAddr?.hostname,
  });
}
