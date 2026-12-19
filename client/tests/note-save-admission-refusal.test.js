import { describe, expect, it } from "vitest";
import { classifyNoteSaveFailure, isCredentialsRefused } from "../noteSaveQueue.js";

describe("Save admission certainty", () => {
  it("permits authentication retry only for the typed 401, independently of detail prose", () => {
    for (const detail of [undefined, "Invalid authentication credentials.", "Changed display text"]) {
      expect(isCredentialsRefused({ response: { status: 401, data: { code: "credentials_refused", detail } } })).toBe(true);
      expect(isCredentialsRefused({ response: { status: 401, data: { detail } } })).toBe(false);
    }
    expect(isCredentialsRefused({ response: { status: 403, data: { code: "credentials_refused" } } })).toBe(false);
    expect(isCredentialsRefused({ response: { status: 401, data: { code: "operation_partial" } } })).toBe(false);
    expect(isCredentialsRefused(Error("lost"))).toBe(false);
  });
  it.each([
    [401, "credentials_refused"],
    [403, "operation_not_permitted"],
    [503, "setup_required"],
    [401, "mutation_authority_required"],
  ])("uses the %s refusal code %s, not the wording", (status, code) => {
    expect(classifyNoteSaveFailure({ response: { status, data: { code, detail: "Display text can change" } } }, "sending")).toBe("known-no-write");
  });
  it.each([
    [401, "Invalid authentication credentials"],
    [401, "Invalid authentication credentials."],
    [403, "read-only mode"],
    [403, "This account cannot perform that operation."],
    [503, "setup_required"],
  ])("leaves an uncoded %s unknown even with familiar wording", (status, detail) => {
    expect(classifyNoteSaveFailure({ response: { status, data: { detail } } }, "sending")).toBe("unknown");
    expect(classifyNoteSaveFailure({ response: { status } }, "sending")).toBe("unknown");
  });
});
