// SPDX-License-Identifier: LGPL-3.0-only
export const operation = "editNotes";

import {
  invalid_file_name,
  invalid_folder_path,
} from "@server/api_messages.ts";
import { ValueError } from "@server/files/file_serving.ts";
import { OperationError, toOperationResponse } from "@server/plugins/errors.ts";
import { HttpError, type PathfinderRequest } from "@pathfinder/pathfinder";
import type { Context } from "@pathfinder/pathfinder";
import {
  routeAuth,
  routeNoteOperations,
} from "@server/vaults/route_adapters.ts";
import { committedJson } from "@server/auth/http_policy.ts";
import { deliverAdmissionRefusals } from "@server/auth/admission_refusal.ts";
import { encodeVaultPath } from "../../../../../../shared/vault_urls.ts";

/** Upload a file into the given directory (relative to the notes
 * root), creating the directory if needed. */
export default deliverAdmissionRefusals(
  async (request: PathfinderRequest, context?: Context) => {
    const operations = routeNoteOperations(context);
    try {
      const lease = await routeAuth(context).noteMutationLease(request._raw);
      const form = await request.body.form();
      const file = form.get("file");
      if (!(file instanceof File)) {
        throw new HttpError(422, "file field is required");
      }
      const directory = form.get("directory") ?? "";
      if (typeof directory !== "string" || directory.split("/", 1)[0] === "_") {
        throw new HttpError(400, invalid_folder_path);
      }
      const body = new Uint8Array(await file.arrayBuffer());
      const uploaded = await operations!.uploadFile(
        directory,
        file.name,
        body,
        {
          origin: "api",
          lease,
        },
      );
      const urls = context?.state.vaultRequest?.urls;
      if (!urls) return committedJson(uploaded);
      const folder = directory ? `${directory}/` : "";
      // The upload owner supplies the encoded, collision-adjusted basename.
      const markdownFolder = encodeVaultPath(folder).replaceAll("(", "%28")
        .replaceAll(")", "%29");
      return committedJson({
        filename: uploaded.filename,
        url: urls.note(`${folder}${uploaded.filename}`),
        markdownUrl: `/${markdownFolder}${uploaded.url}`,
      });
    } catch (e) {
      if (e instanceof OperationError) return toOperationResponse(e);
      if (e instanceof ValueError) {
        throw new HttpError(400, invalid_file_name);
      }
      throw e;
    }
  },
);
