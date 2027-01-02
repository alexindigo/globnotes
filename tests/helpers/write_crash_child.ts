// SPDX-License-Identifier: LGPL-3.0-only
/** Creates one file through the vault's effects. Just before the system call
 * with the given number it says so and waits for the test to kill it. */
import { VaultEffects } from "../../server/hub/effects.ts";
import { HubGate } from "../../server/hub/gate.ts";

const [vault, text, stop] = Deno.args;
let calls = 0;
const before = (call: string) => {
  if (calls++ === Number(stop)) {
    console.log("KILL");
    Deno.stdin.readSync(new Uint8Array(1));
  }
  console.log(`CALL ${call}`);
};
const openSync = Deno.openSync, linkSync = Deno.linkSync;
const removeSync = Deno.removeSync;
Deno.openSync = (file, options) => {
  before("open");
  const handle = openSync(file, options);
  const write = handle.writeSync.bind(handle);
  const sync = handle.syncSync.bind(handle);
  let took = false;
  handle.writeSync = (bytes) => {
    before("write");
    if (took) return write(bytes);
    took = true; // The first call takes a part only, as a system call may.
    return write(bytes.subarray(0, bytes.length >> 1));
  };
  handle.syncSync = () => {
    before("sync");
    sync();
  };
  return handle;
};
Deno.linkSync = (from, to) => {
  before("link");
  linkSync(from, to);
};
Deno.removeSync = (file, options) => {
  before("remove");
  removeSync(file, options);
};
const effects = new VaultEffects(vault), file = `${vault}/new.md`;
new HubGate().apply([file], "test", [], () => effects.writeNew(file, text));
