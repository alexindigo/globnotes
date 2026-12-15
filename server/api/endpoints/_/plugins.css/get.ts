// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";

import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";

/** Concatenated stylesheets shipped by enabled plugins — Obsidian-style
 * `styles.css` files, served globally. Plugins namespace their own selectors.
 * Read fresh from disk each request so an edit shows without a restart. */
export default function (
  _request?: PathfinderRequest,
  context?: Context,
): Response {
  const styles = routeServices(context).plugins?.getStyleContents() ?? [];
  const body = styles.map(({ id, css }) => `/* ${id} */\n${css}`).join("\n\n");
  return new Response(body, {
    headers: { "content-type": "text/css; charset=utf-8" },
  });
}
