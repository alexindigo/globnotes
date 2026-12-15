// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "readVault";

import { invalid_note_path, note_not_found } from "@server/api_messages.ts";
import { InvalidPathError, NoteNotFoundError } from "@server/notes/models.ts";
import { HttpError, type PathfinderRequest } from "@pathfinder/pathfinder";
import type { Context } from "@pathfinder/pathfinder";
import { routeServices } from "@server/vaults/route_adapters.ts";
import { noteVersion } from "@server/hub/merge.ts";

export default function (
  request: PathfinderRequest<{ path: string }>,
  context?: Context,
) {
  try {
    const note = routeServices(context).notes.get(request.params.path);
    return { ...note, version: noteVersion(note) };
  } catch (e) {
    // Python: the path-param title reaches storage, ValueError maps to the
    // constant message (not the validation detail).
    if (e instanceof InvalidPathError) {
      throw new HttpError(400, invalid_note_path);
    }
    if (e instanceof NoteNotFoundError) {
      throw new HttpError(404, note_not_found);
    }
    throw e;
  }
}
