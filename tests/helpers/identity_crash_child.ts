// SPDX-License-Identifier: LGPL-3.0-only
// Run the production account workflow and let the parent kill this exact
// process only after its synchronous transaction checkpoint is recorded.
import { GlobalConfig } from "../../server/config.ts";
import { loadInstanceConfig } from "../../server/config/loader.ts";
import {
  singleVaultBindings,
  singleVaultSettings,
} from "../../server/config/single_vault.ts";
import { fixtureScope } from "./fixture_scope.ts";
import { openFixtureIdentity } from "./identity_fixture.ts";
import { ownedRecordDirectory, recordChannel } from "./owned_record_channel.ts";
import {
  checkpointDirectory,
  checkpointFile,
  crashCheckpoint,
} from "./identity_crash_protocol.ts";
import { signIn } from "./session_delivery.ts";

await fixtureScope(async (scope) => {
  const [instance, artifacts, modeArg, phaseArg, operationId] = Deno.args;
  const mode = modeArg === "setup" || modeArg === "provision"
    ? modeArg
    : undefined;
  if (Deno.args.length !== 5 || !mode) {
    throw new Error("Invalid crash child arguments");
  }
  const output = await ownedRecordDirectory(
    scope,
    artifacts,
    checkpointDirectory,
  );
  const env = { GLOBNOTES__VAULTS_BASEPATH: instance };
  const config = new GlobalConfig(singleVaultSettings(
    loadInstanceConfig({
      env,
      vaults: singleVaultBindings,
      overlayPath: null,
    }),
    env,
  ));
  const opened = await openFixtureIdentity(scope, config, null, () => {
    throw new Error("Account recovery fixture does not start plugins");
  }, {
    transactionCheckpoint(phase) {
      if (phase !== phaseArg) return;
      const written = channel.publish({ mode, phase, operationId }, {
        exclusive: true,
      });
      if (!("bytes" in written)) {
        throw new Error("Checkpoint record must be synchronous");
      }
      // No exception unwinding, timers or guessed scheduling. The caller owns
      // the other end of stdin and kills this child once the record arrives.
      Deno.stdin.readSync(new Uint8Array(1));
      throw new Error("Crash child input closed before the parent killed it");
    },
  });
  const work = scope.admit(async () => {
    if (mode === "setup") {
      const issued = await opened.bootstrap.setup({
        username: "alice",
        password: "fixture-password",
        everybody: "none",
        updateId: operationId,
      });
      await issued.body.cancel();
    } else {
      const { principal } = await signIn(opened.sessions, {
        username: "alice",
        password: "fixture-password",
      });
      const { revision, signature } = await opened.acl.view();
      const body = await opened.provisioning.createAndAdd(principal, {
        login: "jordan",
        temporaryPassword: "temporary-password",
        level: "edit",
        operationId,
        revision,
        signature,
      });
      await body.cancel();
    }
  });
  const channel = recordChannel(output, checkpointFile, crashCheckpoint, {
    label: "account transaction",
    exit: work.then(() => ({ code: 0 }), () => ({ code: 1 })),
  });
  await work;
  throw new Error("Requested transaction checkpoint was not reached");
});
