// SPDX-License-Identifier: LGPL-3.0-only
// Deliberate process loss retains the production journal, not fixture scratch.
import {
  stagedIdentityFile,
  transactionContext,
} from "./identity_transaction.ts";
const [root, phase] = Deno.args;
const f = transactionContext(root, undefined, (point) => {
  if (point === phase) throw new Error(`identity crash: ${phase}`);
  if (phase === "half" && point === "decided") {
    const link = Deno.linkSync;
    Deno.linkSync = (from, to) => {
      link(from, to);
      const fault = new Error("identity crash: first participant published");
      // The publication set reports an unavailable receipt, not the native cause.
      console.error(fault.message);
      throw fault;
    };
  }
  if (point === "prepared" && phase.startsWith("cleanup-")) {
    const remove = Deno.removeSync;
    const fileToFail = phase === "cleanup-journal"
      ? `${root}/identity-transaction.json`
      : stagedIdentityFile(
        phase === "cleanup-access" ? `${root}/vault` : root,
        phase === "cleanup-access" ? "grants" : "accounts",
        root,
      );
    Deno.removeSync = (path, options) => {
      if (String(path) === fileToFail) {
        throw new Error(`identity crash: ${phase}`);
      }
      return remove(path, options);
    };
    throw new Error("identity crash: before decision");
  }
});
const staged = await f.stage();
f.transaction.commit(staged.meta, staged.parts, f.lease);
