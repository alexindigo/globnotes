// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "mcp";

/** DELETE /_/mcp — stateless MCP has no sessions or server-initiated streams:
 * 405 with `Allow: POST` (server/mcp/endpoint.ts). */

import {
  type Context,
  HttpError,
  type PathfinderRequest,
} from "@pathfinder/pathfinder";
import { preparedMcp } from "@server/vaults/routes.ts";

export default function (
  request: PathfinderRequest,
  context: Context,
): Response {
  const mcp = preparedMcp(context);
  if (!mcp) throw new HttpError(404, "Not Found");
  return mcp.notAllowed(request._raw);
}
