// SPDX-License-Identifier: LGPL-3.0-only
import { describe, expect, it } from "vitest";
import { pluginFailureText } from "../pluginFailureText.js";

describe("pluginFailureText", () => {
  it.each([
    [{ status: "ready" }, null],
    [{ status: "starting" }, null],
    [{ status: "failed" }, "Failed: runtime error"],
    [{ status: "failed", diagnostics: [{ detail: "invalid manifest" }, { detail: "later" }] }, "Failed: invalid manifest"],
    [{ status: "failed", failure: { detail: "it did not start in time", retry: "scheduled" }, diagnostics: [{ detail: "other" }] },
      "Failed: it did not start in time. Trying again."],
    [{ status: "starting", failure: { detail: "it crashed", retry: "scheduled" } }, "Failed: it crashed. Trying again."],
    [{ status: "failed", failure: { detail: "it crashed.", retry: "manual" } }, "Failed: it crashed. Turn it off and on to try again."],
    [{ status: "failed", failure: { detail: "plugin failed to load: x", retry: "none" } }, "Failed: plugin failed to load: x"],
  ])("says %j as %j", (plugin, text) => expect(pluginFailureText(plugin)).toBe(text));
});
