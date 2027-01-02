// SPDX-License-Identifier: LGPL-3.0-only
import { describe, expect, it, vi } from "vitest";
import { createAppShell } from "../appShell.js";

function fixture({ unsaved = false } = {}) {
  const loaded = vi.fn(), failed = vi.fn(), work = { unsaved };
  const shell = createAppShell({ loaded, failed, hasUnsavedWork: () => work.unsaved });
  return { shell, work, seen: () => [shell.state(), loaded.mock.calls.length, failed.mock.calls.length] };
}
const reach = {
  starting: () => {},
  "starting, app mounted": shell => shell.mounted(),
  shown: shell => { shell.mounted(); shell.opened(); },
  failed: shell => shell.unavailable(),
  "failed, app mounted": shell => { shell.mounted(); shell.unavailable(); },
};
const signedOut = () => true, signedInAgain = () => false;

describe("what the app shell shows", () => {
  it.each([
    // from, what happens, then: state, times the app was put on screen, times the message was
    ["starting", "mounted", "starting", 1, 0],
    ["starting", "opened", "shown", 1, 0],
    ["starting", "unavailable", "failed", 0, 1],
    ["starting, app mounted", "mounted", "starting", 1, 0],
    ["starting, app mounted", "opened", "shown", 1, 0],
    ["starting, app mounted", "unavailable", "failed", 1, 1],
    ["shown", "mounted", "shown", 1, 0],
    ["shown", "opened", "shown", 1, 0],
    ["shown", "unavailable", "shown", 1, 0],
    ["failed", "mounted", "failed", 0, 1],
    ["failed", "opened", "failed", 0, 1],
    ["failed", "unavailable", "failed", 0, 1],
    ["failed, app mounted", "mounted", "failed", 1, 1],
    ["failed, app mounted", "opened", "failed", 1, 1],
    ["failed, app mounted", "unavailable", "failed", 1, 1],
  ])("%s, then %s: %s", (from, event, state, loaded, failed) => {
    const f = fixture();
    reach[from](f.shell);
    const answer = f.shell[event]();
    expect(f.seen()).toEqual([state, loaded, failed]);
    if (event === "unavailable") expect(answer).toBe(state === "failed");
  });

  it("an explicit logout whose next page can't be opened leaves the message, not the vault", () => {
    const f = fixture();
    reach.shown(f.shell);
    f.shell.loggedOut(signedOut);
    expect(f.seen()).toEqual(["shown", 1, 0]);
    expect(f.shell.unavailable()).toBe(true);
    expect(f.seen()).toEqual(["failed", 1, 1]);
  });

  it.each([
    ["a page opened after the logout", f => { f.shell.loggedOut(signedOut); f.shell.opened(); }],
    ["someone signed in again", f => f.shell.loggedOut(signedInAgain)],
    ["text was typed after the logout question", f => { f.shell.loggedOut(signedOut); f.work.unsaved = true; }],
  ])("the app stays if %s", (_label, arrange) => {
    const f = fixture();
    reach.shown(f.shell);
    arrange(f);
    expect(f.shell.unavailable()).toBe(false);
    expect(f.seen()).toEqual(["shown", 1, 0]);
  });
});
