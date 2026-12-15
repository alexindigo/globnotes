// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";

import { note_not_found } from "@server/api_messages.ts";
import { InvalidPathError, NoteNotFoundError } from "@server/notes/models.ts";
import { folderLevel } from "@server/notes/folder_level.ts";
import {
  type Context,
  HttpError,
  type PathfinderRequest,
} from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";

/** Tree notes carry `path` (identity) and `title` (display label). */
export default function (request: PathfinderRequest, context?: Context) {
  const dirPath = request.query.get("path") ?? "";
  try {
    return folderLevel(dirPath, routeServices(context));
  } catch (e) {
    if (e instanceof InvalidPathError) throw new HttpError(400, e.message);
    if (e instanceof NoteNotFoundError) {
      throw new HttpError(404, note_not_found);
    }
    throw e;
  }
}
