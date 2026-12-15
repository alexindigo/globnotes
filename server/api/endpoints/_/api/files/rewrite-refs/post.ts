// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "editNotes";

import { OperationError, toOperationResponse } from "@server/plugins/errors.ts";
import { HttpError, type PathfinderRequest } from "@pathfinder/pathfinder";
import type { Context } from "@pathfinder/pathfinder";
import {
  routeAuth,
  routeNoteOperations,
} from "@server/vaults/route_adapters.ts";
import { committedJson } from "@server/auth/http_policy.ts";
import { deliverAdmissionRefusals } from "@server/auth/admission_refusal.ts";

export default deliverAdmissionRefusals(
  async (request: PathfinderRequest, context?: Context) => {
    const operations = routeNoteOperations(context);
    try {
      const lease = await routeAuth(context).noteMutationLease(request._raw);
      const oldPath = request.query.get("old_path") ?? "";
      const newPath = request.query.get("new_path") ?? "";
      await operations!.rewriteRefs(oldPath, newPath, {
        origin: "api",
        lease,
      });
    } catch (e) {
      // Guard cancellations/conflicts keep their structured wire envelope;
      // only genuine storage failures fall through to the legacy 500.
      if (e instanceof OperationError) return toOperationResponse(e);
      if (e instanceof HttpError) throw e;
      throw new HttpError(500, (e as Error).message);
    }
    return committedJson(null);
  },
);
