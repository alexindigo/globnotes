import { expect, it } from "vitest";
import { noteIndexText, sidebarText, switcherEmptyText } from "../listTexts.js";

it.each([
  ["loading", "Loading the list of notes..."],
  ["retrying", "The list of notes can't be loaded right now. Trying again..."],
  ["failed", "The list of notes could not be loaded."],
  ["ready", null],
])("says about a note index that is %s: %s", (status, text) => expect(noteIndexText(status)).toBe(text));

it.each([
  ["ready", "word", 0, "No matching notes."],
  ["ready", "  ", 0, null],
  ["ready", "word", 2, null],
  ["loading", "word", 0, "Loading the list of notes..."],
  ["loading", "", 0, "Loading the list of notes..."],
  ["retrying", "word", 0, "The list of notes can't be loaded right now. Trying again..."],
  ["retrying", "", 3, null],
  ["failed", "word", 0, "The list of notes could not be loaded."],
])("the quick switcher with a %s index, %j and %i results says %s", (status, query, results, text) =>
  expect(switcherEmptyText(status, query, results)).toBe(text));

it.each([
  ["loading", null],
  ["retrying", "Your notes can't be loaded right now. Trying again..."],
  ["failed", "Your notes could not be loaded."],
  ["ready", null],
])("says in a sidebar that is %s: %s", (status, text) => expect(sidebarText(status)).toBe(text));
