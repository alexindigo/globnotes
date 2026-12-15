// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";

import { note_not_found } from "@server/api_messages.ts";
import { InvalidPathError, NoteNotFoundError } from "@server/notes/models.ts";
import { HttpError, type PathfinderRequest } from "@pathfinder/pathfinder";
import type { Context } from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";

export default function (request: PathfinderRequest, context?: Context) {
  const path = request.query.get("path") ?? "";
  const newPath = request.query.get("new_path") ?? "";
  try {
    return routeServices(context).notes.previewRename(path, newPath);
  } catch (e) {
    if (e instanceof InvalidPathError) throw new HttpError(400, e.message);
    if (e instanceof NoteNotFoundError) {
      throw new HttpError(404, note_not_found);
    }
    throw e;
  }
}
