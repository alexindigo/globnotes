// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";

/** GET /_/api/search — full-text search. Defaults ported from the Python
 * route: sort=score, order=desc, nested=true, folder=None, limit=None;
 * offset (default 0) skips results, in the index. */

import { invalid_folder_path } from "@server/api_messages.ts";
import { isReadableNotePath } from "@server/helpers.ts";
import { nonNegativeQueryInteger } from "@server/query_params.ts";
import { HttpError, type PathfinderRequest } from "@pathfinder/pathfinder";
import type { Context } from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";

export default function (request: PathfinderRequest, context?: Context) {
  const term = request.query.get("term") ?? "*";
  // FastAPI Literal validation: invalid sort/order values are 422 with
  // the literal_error shape.
  const sortParam = request.query.get("sort") ?? "score";
  const orderParam = request.query.get("order") ?? "desc";
  if (!["score", "path", "lastModified", "title"].includes(sortParam)) {
    throw new HttpError(422, [{
      type: "literal_error",
      loc: ["query", "sort"],
      msg: "Input should be 'score', 'path', 'lastModified' or 'title'",
      input: sortParam,
      ctx: { expected: "'score', 'path', 'lastModified' or 'title'" },
    }]);
  }
  if (!["asc", "desc"].includes(orderParam)) {
    throw new HttpError(422, [{
      type: "literal_error",
      loc: ["query", "order"],
      msg: "Input should be 'asc' or 'desc'",
      input: orderParam,
      ctx: { expected: "'asc' or 'desc'" },
    }]);
  }
  // Python route maps lastModified → last_modified for the index.
  const sort = (sortParam === "lastModified" ? "last_modified" : sortParam) as
    | "score"
    | "path"
    | "title"
    | "last_modified";
  const order = orderParam as "asc" | "desc";
  // The page window, cut by the index (the MCP search pages the same way).
  const limit = nonNegativeQueryInteger(request.query, "limit");
  const offset = nonNegativeQueryInteger(request.query, "offset") ?? 0;
  const nested = request.query.get("nested") !== "false";
  const folder = request.query.get("folder") ?? undefined;

  if (folder !== undefined) {
    try {
      // An existing folder: the read-path rule, as the note reads use.
      isReadableNotePath(folder);
    } catch {
      throw new HttpError(400, invalid_folder_path);
    }
  }
  const { indexer } = routeServices(context);
  if (!indexer) throw new HttpError(500, "index unavailable");
  return indexer.search(term, sort, order, limit, nested, folder, offset);
}
