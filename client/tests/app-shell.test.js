// SPDX-License-Identifier: LGPL-3.0-only
import { describe, expect, it, vi } from "vitest";
import { createAppShell } from "../appShell.js";

function fixture({ unsaved = false } = {}) {
  const loaded = vi.fn(), failed = vi.fn(), work = { unsaved };
  const shell = createAppShell({ loaded, failed, hasUnsavedWork: () => work.unsaved });
  return { shell, work, seen: () => [shell.state(), loaded.mock.calls.length, failed.mock.calls.map(([state]) => state)] };
}
const again = () => true, final = () => false;
const reach = {
  starting: () => {},
  "starting, app mounted": shell => shell.mounted(),
  shown: shell => { shell.mounted(); shell.opened(); },
  waiting: shell => shell.unavailable(again),
  "waiting, app mounted before": shell => { shell.mounted(); shell.unavailable(again); },
  failed: shell => shell.unavailable(final),
  "failed, app mounted before": shell => { shell.mounted(); shell.unavailable(final); },
};
const events = {
  mounted: shell => shell.mounted(), opened: shell => shell.opened(),
  "unavailable, another try coming": shell => shell.unavailable(again), "unavailable for good": shell => shell.unavailable(final),
};
const signedOut = () => true, signedInAgain = () => false;

describe("what the app shell shows", () => {
  it.each([
    // from, what happens, then: state, times the app was put on screen, the messages shown
    ["starting", "mounted", "starting", 1, []],
    ["starting", "opened", "shown", 1, []],
    ["starting", "unavailable, another try coming", "waiting", 0, ["waiting"]],
    ["starting", "unavailable for good", "failed", 0, ["failed"]],
    ["starting, app mounted", "mounted", "starting", 1, []],
    ["starting, app mounted", "opened", "shown", 1, []],
    ["starting, app mounted", "unavailable, another try coming", "waiting", 1, ["waiting"]],
    ["starting, app mounted", "unavailable for good", "failed", 1, ["failed"]],
    ["shown", "mounted", "shown", 1, []],
    ["shown", "opened", "shown", 1, []],
    ["shown", "unavailable, another try coming", "shown", 1, []],
    ["shown", "unavailable for good", "shown", 1, []],
    ["waiting", "mounted", "waiting", 0, ["waiting"]],
    ["waiting", "opened", "shown", 1, ["waiting"]],
    ["waiting", "unavailable, another try coming", "waiting", 0, ["waiting"]],
    ["waiting", "unavailable for good", "failed", 0, ["waiting", "failed"]],
    ["waiting, app mounted before", "mounted", "waiting", 1, ["waiting"]],
    ["waiting, app mounted before", "opened", "shown", 2, ["waiting"]],
    ["failed", "mounted", "failed", 0, ["failed"]],
    ["failed", "opened", "shown", 1, ["failed"]],
    ["failed", "unavailable, another try coming", "waiting", 0, ["failed", "waiting"]],
    ["failed", "unavailable for good", "failed", 0, ["failed"]],
    ["failed, app mounted before", "mounted", "failed", 1, ["failed"]],
    ["failed, app mounted before", "opened", "shown", 2, ["failed"]],
  ])("%s, then %s: %s", (from, event, state, loaded, messages) => {
    const f = fixture();
    reach[from](f.shell);
    const answer = events[event](f.shell);
    expect(f.seen()).toEqual([state, loaded, messages]);
    if (event.startsWith("unavailable")) expect(answer).toBe(state !== "shown");
  });

  it("nothing decides about another try while the app stays", () => {
    const f = fixture(), decide = vi.fn();
    reach.shown(f.shell);
    f.shell.unavailable(decide);
    expect(decide).not.toHaveBeenCalled();
  });

  it.each([[again, "waiting"], [final, "failed"]])("an explicit logout whose next page can't be opened leaves the message, not the vault", (another, state) => {
    const f = fixture();
    reach.shown(f.shell);
    f.shell.loggedOut(signedOut);
    expect(f.seen()).toEqual(["shown", 1, []]);
    expect(f.shell.unavailable(another)).toBe(true);
    expect(f.seen()).toEqual([state, 1, [state]]);
    f.shell.opened();
    expect(f.seen()).toEqual(["shown", 2, [state]]);
    expect(f.shell.unavailable(another)).toBe(false);
  });

  it.each([
    ["a page opened after the logout", f => { f.shell.loggedOut(signedOut); f.shell.opened(); }],
    ["someone signed in again", f => f.shell.loggedOut(signedInAgain)],
    ["text was typed after the logout question", f => { f.shell.loggedOut(signedOut); f.work.unsaved = true; }],
  ])("the app stays if %s", (_label, arrange) => {
    const f = fixture();
    reach.shown(f.shell);
    arrange(f);
    expect(f.shell.unavailable(final)).toBe(false);
    expect(f.seen()).toEqual(["shown", 1, []]);
  });
});
