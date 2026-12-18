// SPDX-License-Identifier: LGPL-3.0-only
import type { IdentityCheckpoint } from "../../server/auth/transaction.ts";
import { objectRecordSchema } from "./record_schema.ts";

export const crashPhases = {
  "staged-access": false,
  "staged-accounts": false,
  "prepared": false,
  "decision-attempt": false,
  "decided": true,
  "published-access": true,
  "published-accounts": true,
  "installed": true,
  "retiring": true,
  "journal-unlinked": true,
  "retired": true,
} satisfies Record<
  Exclude<IdentityCheckpoint, "staged-signing" | "published-signing">,
  boolean
>;
export type CrashMode = "setup" | "provision";
export type RegistryCrashMode = "registry-setup" | "account-only";
export const checkpointDirectory = "transaction-checkpoint";
export const checkpointFile = "reached.json";

export const crashCheckpoint = objectRecordSchema(
  "account transaction checkpoint",
  (value) => {
    const { mode, phase, operationId } = value;
    if (
      Object.keys(value).length !== 3 ||
      (mode !== "setup" && mode !== "provision" &&
        mode !== "registry-setup" && mode !== "account-only") ||
      typeof phase !== "string" || !(Object.hasOwn(crashPhases, phase) ||
        phase === "staged-signing" || phase === "published-signing") ||
      typeof operationId !== "string" || !/^[0-9a-f-]{36}$/.test(operationId)
    ) throw new TypeError("Invalid account transaction checkpoint");
    return { mode, phase: phase as IdentityCheckpoint, operationId } as const;
  },
);
