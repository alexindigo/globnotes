// SPDX-License-Identifier: LGPL-3.0-only
import { AdmissionRefusal } from "../auth/admission_refusal.ts";
import type { VaultAuthorityLease } from "../auth/authority.ts";
import { ownOutcomeResponse } from "../auth/http_policy.ts";
import type { InvocationOptions } from "./host.ts";

const unknownOutcome = Object.freeze({
  code: "plugin_outcome_unknown",
  detail: "The plugin callback was dispatched; its outcome is unknown.",
});

function unknownResponse() {
  return ownOutcomeResponse(Response.json(unknownOutcome, {
    status: 500,
    headers: { "cache-control": "no-store" },
  }));
}

/** Own the outcome from the actual Worker post, not from request admission.
 * Only errors before a possible effect can report that nothing was applied. */
export async function dispatchPluginHttp<T>(
  lease: VaultAuthorityLease | undefined,
  invoke: (dispatch: InvocationOptions["requestDispatch"]) => Promise<T>,
  deliver: (value: T, unknown: typeof unknownOutcome | undefined) => Response,
  beforeDispatchFailure: (error: unknown) => never = (error) => {
    throw error;
  },
): Promise<Response> {
  let mayWrite = false;
  let posted = false;
  try {
    const result = await invoke(
      lease && {
        assertCurrent() {
          lease.assertCurrent();
          // Endpoint GETs can use the same write RPCs when the caller is an
          // Editor. A merely read-admitted View caller cannot write.
          if (lease.operation !== "readVault") mayWrite = true;
          else {
            try {
              lease.viewer.assertCurrent("editNotes");
              mayWrite = true;
            } catch (error) {
              if (
                !(error instanceof AdmissionRefusal) ||
                error.code !== "operation_not_permitted"
              ) throw error;
            }
          }
        },
        posted() {
          posted = true;
        },
      },
    );
    lease?.assertCurrent();
    return deliver(result, posted && mayWrite ? unknownOutcome : undefined);
  } catch (error) {
    if (posted && mayWrite) return unknownResponse();
    return beforeDispatchFailure(error);
  }
}
