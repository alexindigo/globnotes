import { beforeEach, describe, expect, it } from "vitest";
import {
  hasUnsavedWork,
  registerSessionParticipant,
  resolveParticipants,
  resolveParticipantSettlement,
  settleRouteDeparture,
} from "../sessionActions.js";
import { boundedMilestone } from "./helpers/bounded-milestone.js";

describe("sessionActions", () => {
  let dispose;
  beforeEach(() => {
    dispose?.();
    dispose = null;
  });

  it("proceeds immediately with no dirty participants", async () => {
    dispose = registerSessionParticipant("a", {
      hasUnsavedChanges: () => false,
    });
    expect(await resolveParticipants("logout")).toBe("proceed");
    expect(hasUnsavedWork()).toBe(false);
  });

  it("cancel preserves credentials and work (no save, no discard)", async () => {
    const calls = [];
    dispose = registerSessionParticipant("a", {
      hasUnsavedChanges: () => true,
      requestDecision: () => Promise.resolve("cancel"),
      save: () => calls.push("save"),
      discard: () => calls.push("discard"),
    });
    expect(await resolveParticipants("logout")).toBe("cancel");
    expect(calls).toEqual([]);
  });

  it("a failed/guard-blocked save aborts the handoff", async () => {
    dispose = registerSessionParticipant("a", {
      hasUnsavedChanges: () => true,
      requestDecision: () => Promise.resolve("save"),
      save: () => Promise.resolve(false), // plugin-cancelled save
    });
    expect(await resolveParticipants("logout")).toBe("cancel");
  });

  it("save then proceed; discard is explicit", async () => {
    const calls = [];
    dispose = registerSessionParticipant("a", {
      hasUnsavedChanges: () => true,
      requestDecision: () => Promise.resolve("save"),
      save: () => {
        calls.push("save");
        return Promise.resolve(true);
      },
      discard: () => calls.push("discard"),
    });
    expect(await resolveParticipants("logout")).toBe("proceed");
    expect(calls).toEqual(["save"]);

    const calls2 = [];
    dispose();
    dispose = registerSessionParticipant("b", {
      hasUnsavedChanges: () => true,
      requestDecision: () => Promise.resolve("discard"),
      discard: () => calls2.push("discard"),
    });
    expect(await resolveParticipants("logout")).toBe("proceed");
    expect(calls2).toEqual(["discard"]);
  });
  it('shares one held handoff between legacy outcome and truthful settlement consumers',async()=>{
    const held=Promise.withResolvers();let dirty=true,saves=0;
    dispose=registerSessionParticipant('a',{hasUnsavedChanges:()=>dirty,requestDecision:async()=> 'save',save:async()=>{saves++;await held.promise;dirty=false;return true;}});
    const legacy=resolveParticipants('credentials'),detailed=resolveParticipantSettlement('credentials');
    expect(resolveParticipants('credentials')).toBe(legacy);expect(resolveParticipantSettlement('credentials')).toBe(detailed);
    held.resolve();expect(await legacy).toBe('proceed');expect(await detailed).toEqual({outcome:'proceed',saved:true,discarded:false});expect(saves).toBe(1);
  });
  it('retains explicit Discard in a mixed successful settlement instead of calling every change saved',async()=>{
    let dirty=true;
    dispose=registerSessionParticipant('a',{hasUnsavedChanges:()=>dirty,requestDecision:async()=> 'save',save:async()=>{dirty=false;return true;}});
    const other=registerSessionParticipant('b',{hasUnsavedChanges:()=>true,requestDecision:async()=> 'discard',discard:()=>{}});
    try{expect(await resolveParticipantSettlement('credentials')).toEqual({outcome:'proceed',saved:true,discarded:true});}finally{other();}
  });

  it.each(["logout", "finishing setup", "switching vaults"])("settles dirty settings for %s after a note-only departure", async action => {
    const noteRequested = Promise.withResolvers(), noteDecision = Promise.withResolvers();
    const calls = [];
    let noteDirty = true;
    dispose = registerSessionParticipant("note", {
      hasUnsavedChanges: () => noteDirty,
      requestDecision(reason) { calls.push(["note", reason]); noteRequested.resolve(); return noteDecision.promise; },
      save() { calls.push(["note saved"]); noteDirty = false; return true; },
    });
    const other = registerSessionParticipant("settings", {
      hasUnsavedChanges: () => true,
      requestDecision(reason) { calls.push(["settings", reason]); return "cancel"; },
    });
    try {
      const departure = settleRouteDeparture(false);
      await boundedMilestone(noteRequested.promise, "note-only decision requested");
      const identity = resolveParticipants(action);
      const details = resolveParticipantSettlement(action);
      expect(calls).toEqual([["note", "leaving this note"]]);
      noteDecision.resolve("save");
      expect(await departure).toBe(true);
      expect(await identity).toBe("cancel");
      expect(await details).toEqual({ outcome: "cancel", saved: false, discarded: false });
      expect(calls).toEqual([["note", "leaving this note"], ["note saved"], ["settings", action]]);
    } finally { noteDecision.resolve("cancel"); other(); }
  });
});
