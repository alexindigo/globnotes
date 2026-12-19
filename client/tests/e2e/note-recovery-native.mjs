// Ordinary HTTP draft recovery for a reused Note, including the chosen save base.
import { runIdentityCase } from "./identity-fixture.mjs";
import { noteRecoveryChoice } from "../helpers/native-note-recovery.mjs";

async function noteRecoveryVariants(fixture, draft) {
  // Each decision owns a separate browser context, vault and artifact directory.
  const recover = async decision => {
    let outcome;
    await fixture(`note-recovery-${draft === "" ? "empty" : "nonempty"}-${decision === "Resume Draft" ? "resume" : "delete"}`, {}, async f => {
      outcome = await noteRecoveryChoice(f, { draft, decision });
    });
    return outcome;
  };
  const results = await Promise.allSettled(["Resume Draft", "Delete Draft"].map(recover));
  const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
  if (errors.length) throw new AggregateError(errors, "Note recovery variants failed");
  return results.map(result => result.value);
}

await runIdentityCase("note-recovery-native", Deno.args, async ({ outcomes, fixture }) => {
  for (const draft of ["", "B retained first\n\nB retained middle\n\nB retained last\n"]) {
    outcomes.push(...await noteRecoveryVariants(fixture, draft));
  }
});
