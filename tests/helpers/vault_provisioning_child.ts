// SPDX-License-Identifier: LGPL-3.0-only
import { assert } from "@std/assert";
import { fixtureScope } from "./fixture_scope.ts";
import { prepareCreation } from "./vault_creation.ts";

const [root, operationId] = Deno.args;
await fixtureScope(async (scope) => {
  const f = await prepareCreation(root, scope, {
    reopen: true,
    env: { GLOBNOTES_BRAVO_PATH: `${root}/bravo` },
    transactionCheckpoint(phase) {
      if (phase === "published-accounts") {
        throw new Error("interrupted exact registry participants");
      }
    },
  });
  await f.openRegistered();
  const context = await f.routes.bind(
    f.request("/_/api/access", { headers: f.headers }),
    "bravo",
  );
  const before = await context.access.vault.acl.view();
  assert(before.grants[f.sessions.accounts.byLogin("alice")!.id] === "admin");
  await context.provisioning().createAndAdd(context.principal, {
    login: "teammate",
    temporaryPassword: "temporary-teammate-password",
    level: "view",
    operationId,
    revision: before.revision,
    signature: before.signature,
  });
});
