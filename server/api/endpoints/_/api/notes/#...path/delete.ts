// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "editNotes";

import { invalid_note_path, note_not_found } from "@server/api_messages.ts";
import { InvalidPathError, NoteNotFoundError } from "@server/notes/models.ts";
import { OperationError, toOperationResponse } from "@server/plugins/errors.ts";
import {
  type Context,
  HttpError,
  type PathfinderRequest,
} from "@pathfinder/pathfinder";
import { parseBase } from "@server/hub/gate.ts";
import {
  routeAuth,
  routeNoteOperations,
} from "@server/vaults/route_adapters.ts";
import { deliverAdmissionRefusals } from "@server/auth/admission_refusal.ts";
import { committedJson } from "@server/auth/http_policy.ts";

export default deliverAdmissionRefusals(
  async (request: PathfinderRequest<{ path: string }>, context?: Context) => {
    try {
      const operations = routeNoteOperations(context);
      const lease = await routeAuth(context).noteMutationLease(request._raw);
      // The version the caller read: a changed note is not deleted.
      const version = request.query.get("base_version");
      let base;
      if (version !== null) {
        try {
          base = parseBase({ kind: "version", version });
        } catch (error) {
          throw new HttpError(400, (error as Error).message);
        }
      }
      await operations!.deleteNote(
        request.params.path,
        { origin: "api", lease },
        undefined,
        undefined,
        undefined,
        base,
      );
    } catch (e) {
      if (e instanceof OperationError) return toOperationResponse(e);
      if (e instanceof InvalidPathError) {
        throw new HttpError(400, invalid_note_path);
      }
      if (e instanceof NoteNotFoundError) {
        throw new HttpError(404, note_not_found);
      }
      throw e;
    }
    return committedJson(null);
  },
);
