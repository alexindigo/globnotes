// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";

import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";

export default function (_request?: PathfinderRequest, context?: Context): {
  path: string;
  title: string;
  aliases: string[];
}[] {
  const { notes, indexer } = routeServices(context);
  const paths = notes.getPaths();
  const meta = indexer?.noteMetaFor(paths) ?? {};
  return paths.map((path) => ({
    path,
    title: meta[path]?.title ?? path.split("/").pop() ?? path,
    aliases: meta[path]?.aliases ?? [],
  }));
}
