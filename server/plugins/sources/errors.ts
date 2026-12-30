// SPDX-License-Identifier: LGPL-3.0-only
/** The one failure of reading a plugin source. */
import type { GitterError, GitterErrorCode } from "@alexindigo/gitter";

/**
 * - `not-allowed`: the operator does not allow this source
 * - `no-address`: the source is allowed, but has no address
 * - `unknown-commit`: read the registry again to get a commit that can be read
 * - `unreachable`: no usable answer from the source; a retry may help
 * - `invalid`: the registry or a manifest is missing or wrong
 * - `needs-newer-app`: the plugin needs a newer globnotes
 * - `refused`: too large, a link, an unsafe file name or Git LFS
 */
export type PluginSourceErrorKind =
  | "not-allowed"
  | "no-address"
  | "unknown-commit"
  | "unreachable"
  | "invalid"
  | "needs-newer-app"
  | "refused";

/** The message can hold text from the source. */
export class PluginSourceError extends Error {
  override readonly name = "PluginSourceError";
  constructor(
    readonly kind: PluginSourceErrorKind,
    readonly source: string,
    message: string,
    /** The file or folder that is wrong, from the root of the source. */
    readonly file?: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** Every code of gitter, so that a new one does not pass the type check. */
const KINDS: Readonly<Record<GitterErrorCode, PluginSourceErrorKind>> = {
  "address": "unreachable",
  "redirect": "unreachable",
  "http": "unreachable",
  "not-git": "unreachable",
  "unsupported": "unreachable",
  "refused": "unreachable",
  "protocol": "unreachable",
  "bad-object": "unreachable",
  "commit-unavailable": "unknown-commit",
  "empty": "invalid",
  "not-found": "invalid",
  "limit": "refused",
  "unsafe-path": "refused",
  "lfs": "refused",
};

/** `file` is what was being read. It is kept where its content is the reason,
 * not where the source did not answer. */
export function fromGitter(
  error: GitterError,
  source: string,
  file?: string,
): PluginSourceError {
  const kind = KINDS[error.code];
  const about = kind === "invalid" || kind === "refused" ? file : undefined;
  return new PluginSourceError(kind, source, error.message, about, {
    cause: error,
  });
}
