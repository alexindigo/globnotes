// @vitest-environment jsdom
import { expect, it } from "vitest";
import { shallowRef } from "vue";
import { bindVaultPreferences, vaultPreferenceKey } from "../vaultPreferenceScope.js";
import { expandedFolders, setExpandedFolders, sidebarPinned, sidebarRecent, sidebarVisible } from "../sidebarPreferences.js";
import { createIdentityNoteDraftStore } from "../noteDrafts.js";

it("qualifies sidebar and draft data by stable prefix, account and vault", () => {
  const identity = shallowRef({ principal: { kind: "account" }, accountId: "A", vaultId: "one" });
  const projection = () => identity.value;
  const create = prefix => createIdentityNoteDraftStore({ prefix, identity: projection, tokens: { isCurrentTokenStored: () => true } });
  localStorage.setItem("expandedFolders", '["ambiguous"]');
  const unbind = bindVaultPreferences("/prefix", projection);
  try {
    const a = create("/prefix"); a.save("Same", "A's draft", 1); setExpandedFolders(["A's folder"]);
    const ackA = a.captureAcknowledgement(1);
    identity.value = { ...identity.value, vaultId: "two" };
    const b = create("/prefix");
    expect([b.load("Same", 0), [...expandedFolders.value]]).toEqual([null, []]);
    b.save("Same", "B's draft", 1); setExpandedFolders(["B's folder"]); ackA();
    expect([b.load("Same", 0), create("/other").load("Same", 0)]).toEqual(["B's draft", null]);
    identity.value = { ...identity.value, accountId: "other" };
    expect([create("/prefix").load("Same", 0), [...expandedFolders.value]]).toEqual([null, []]);
    identity.value = { ...identity.value, accountId: "A", vaultId: "one" };
    expect([create("/prefix").load("Same", 0), [...expandedFolders.value], localStorage.getItem("expandedFolders")]).toEqual([
      "A's draft", ["A's folder"], '["ambiguous"]',
    ]);
  } finally { unbind(); localStorage.clear(); }
});

it("projects all sidebar preferences when a selected vault has corrupted folder storage", () => {
  const identity = shallowRef({ principal: { kind: "account" }, accountId: "A", vaultId: "broken" });
  const unbind = bindVaultPreferences("", () => identity.value);
  const snapshot = () => [[...expandedFolders.value], sidebarRecent.value, sidebarVisible.value, sidebarPinned.value];
  try {
    localStorage.setItem(vaultPreferenceKey("expandedFolders"), "{invalid");
    localStorage.setItem(vaultPreferenceKey("sidebarRecent"), "true");
    localStorage.setItem(vaultPreferenceKey("sidebarVisible"), "true");
    localStorage.setItem(vaultPreferenceKey("sidebarPinned"), "true");
    identity.value = { ...identity.value, vaultId: "other" };
    setExpandedFolders(["Other"]);
    expect(snapshot()).toEqual([["Other"], false, false, false]);
    identity.value = { ...identity.value, vaultId: "broken" };
    expect(snapshot()).toEqual([[], true, true, true]);
    expect(localStorage.getItem(vaultPreferenceKey("expandedFolders"))).toBe("{invalid");
    identity.value = { ...identity.value, vaultId: "other" };
    expect(snapshot()).toEqual([["Other"], false, false, false]);
  } finally { unbind(); localStorage.clear(); }
});
