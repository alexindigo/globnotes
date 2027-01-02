// SPDX-License-Identifier: LGPL-3.0-only
/** The code and the text of a failure, for a page that has to explain it. */
import { AdmissionRefusal } from "../auth/admission_refusal.ts";
import {
  PublicationRecoveryRequired,
  StoredConfigConflict,
} from "../config/publication_outcome.ts";
import { PluginContractError } from "./contracts.ts";
import { OperationError } from "./errors.ts";
import {
  PluginSourceError,
  type PluginSourceErrorKind,
} from "./sources/errors.ts";

export interface Failure {
  readonly code: string;
  readonly detail: string;
}

/** Every kind, so that a new one does not pass the type check. None is 403: that
 * is about the account. 424 and not 502, whose body some proxies replace. */
const SOURCE_STATUS: Readonly<Record<PluginSourceErrorKind, number>> = {
  "not-allowed": 409,
  "no-address": 409,
  "unknown-commit": 409,
  "unreachable": 424,
  "invalid": 422,
  "needs-newer-app": 409,
  "refused": 422,
};

/** A plugin failure with its HTTP status, or nothing for any other error. */
export function pluginFailure(
  error: unknown,
):
  | {
    readonly status: number;
    readonly body: Failure & Record<string, unknown>;
  }
  | undefined {
  if (error instanceof PluginContractError) {
    const { status, code, message } = error;
    return { status, body: { code, detail: message } };
  }
  if (error instanceof PluginSourceError) {
    const { kind, source, file, message } = error;
    return {
      status: SOURCE_STATUS[kind],
      body: { code: kind, detail: message, source, file: file ?? null },
    };
  }
  if (error instanceof PublicationRecoveryRequired) {
    return {
      status: 503,
      body: {
        code: "recovery-required",
        detail:
          "A plugin version could not be confirmed on disk. Restart the server to install or turn on plugins again.",
      },
    };
  }
  if (error instanceof StoredConfigConflict) {
    return {
      status: 409,
      body: {
        code: "stored_conflict",
        detail: "The stored plugins changed meanwhile. Try again.",
      },
    };
  }
}

/** The failure of a part of a request whose other part took effect. `unknown`
 * is for an error whose text is not meant for people. */
export function failureOf(error: unknown, unknown: Failure): Failure {
  const known = pluginFailure(error);
  if (known) return { code: known.body.code, detail: known.body.detail };
  if (error instanceof OperationError || error instanceof AdmissionRefusal) {
    return { code: error.code, detail: String(error.detail) };
  }
  return unknown;
}
