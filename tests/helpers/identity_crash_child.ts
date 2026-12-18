// SPDX-License-Identifier: LGPL-3.0-only
// Run the production account workflow and let the parent kill this exact
// process only after its synchronous transaction checkpoint is recorded.
import { GlobalConfig } from "../../server/config.ts";
import { loadInstanceConfig } from "../../server/config/loader.ts";
import { singleVaultSettings } from "../../server/config/single_vault.ts";
import { fixtureScope } from "./fixture_scope.ts";
import { openFixtureIdentity } from "./identity_fixture.ts";
import { ownedRecordDirectory, recordChannel } from "./owned_record_channel.ts";
import {
  checkpointDirectory,
  checkpointFile,
  crashCheckpoint,
} from "./identity_crash_protocol.ts";
import { signIn } from "./session_delivery.ts";
import { IdentityBootstrap } from "../../server/auth/bootstrap.ts";
import { openRegistryIdentity } from "../../server/auth/instance.ts";
import type { IdentityCheckpoint } from "../../server/auth/transaction.ts";

await fixtureScope(async (scope) => {
  const [instance, artifacts, modeArg, phaseArg, operationId] = Deno.args;
  const mode = modeArg === "setup" || modeArg === "provision" ||
      modeArg === "registry-setup" || modeArg === "account-only"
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
  const env = {
    GLOBNOTES__VAULTS_BASEPATH: instance,
    ...(mode === "account-only" ? {} : {
      GLOBNOTES_GLOBNOTES_PATH: `${instance}/globnotes`,
    }),
  };
  const transactionCheckpoint = (phase: IdentityCheckpoint) => {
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
  };
  const loaded = loadInstanceConfig({ env, overlayPath: null });
  const legacy = mode === "setup" || mode === "provision"
    ? await openFixtureIdentity(
      scope,
      new GlobalConfig(singleVaultSettings(loaded, env)),
      null,
      () => {
        throw new Error("Account recovery fixture does not start plugins");
      },
      { transactionCheckpoint },
    )
    : undefined;
  const registered = legacy ? undefined : (await scope.acquire(
    () => openRegistryIdentity(loaded.config, transactionCheckpoint),
    (owner) => owner.close(),
  )).value;
  const bootstrap = legacy?.bootstrap ??
    new IdentityBootstrap(registered!.accounts, registered!.sessions, {
      lease: registered!.lifetime,
      legacy: registered!.legacy,
      target: registered!.registry.setupTarget(),
      transaction: registered!.registry.identityTransaction(),
    });
  if (registered) scope.defer(() => bootstrap.dispose());
  const work = scope.admit(async () => {
    if (mode !== "provision") {
      const issued = await bootstrap.setup({
        username: "alice",
        password: "fixture-password",
        ...(mode === "account-only" ? {} : { everybody: "none" }),
        updateId: operationId,
      });
      await issued.body.cancel();
    } else {
      const { principal } = await signIn(legacy!.sessions, {
        username: "alice",
        password: "fixture-password",
      });
      const { revision, signature } = await legacy!.acl.view();
      const body = await legacy!.provisioning.createAndAdd(principal, {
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
